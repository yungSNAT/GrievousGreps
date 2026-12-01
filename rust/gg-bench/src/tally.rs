//! `tally-audit`: of the turns that used the tool, how many closed with the one-line tally of
//! what it saved, how close that number was to the sum of its `tokens saved ≈ N` footers, and
//! whether it named the call count. It reads Claude Code's transcripts (JSONL) and sends nothing.
//! The shipped metric (`graft_turns_bucket` and `reported_turns_bucket` on `session_summary`) is
//! the same ratio at bucket resolution; this shows which turns and why.

use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};

/// The 2 names the tool answers to; its footers and tallies carry whichever ran it.
const BRANDS: [&str; 2] = ["graft", "trail"];
/// How far past the tally, in UTF-16 units as JavaScript counts, to look for its call count:
/// the rest of the reply would match an unrelated '3 calls'.
const TALLY_WINDOW: usize = 60;
/// Above this, a turn's saving is an estimator artefact (a `--depth all` closure, a vendored
/// tree), reported apart and never in the median.
const IMPLAUSIBLE_TOKENS: u64 = 1_000_000;

#[derive(Default)]
struct Turn {
    calls: u64,
    saved: u64,
    said: Option<f64>,
    stated_calls: bool,
}

/// Claude Code's folder for the current directory: every character of its path that is not an
/// ASCII letter or digit becomes '-', so `C:\Code\a_b` is `C--Code-a-b`.
pub fn default_dir() -> Result<PathBuf, String> {
    let cwd =
        std::env::current_dir().map_err(|e| format!("cannot read the current directory: {e}"))?;
    let slug: String = cwd
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let home = std::env::home_dir().ok_or("cannot find the home directory")?;
    Ok(home.join(".claude").join("projects").join(slug))
}

/// What JavaScript's `\s` and `trim` match: Unicode's White_Space without U+0085, plus U+FEFF.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `s` after `word` in any ASCII case, as a JavaScript `/i` pattern without `u` matches it.
fn strip_word<'a>(s: &'a str, word: &str) -> Option<&'a str> {
    let head = s.get(..word.len())?;
    head.eq_ignore_ascii_case(word).then(|| &s[word.len()..])
}

/// A JavaScript truthy value: present, and not null, false, 0 or "".
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `Number(s)` for a string of digits, commas removed, and dots: 0 when empty, NaN when not a number.
fn js_number(s: &str) -> f64 {
    let s = s.replace(',', "");
    if s.is_empty() {
        return 0.0;
    }
    s.parse().unwrap_or(f64::NAN)
}

/// The sum of the `[graft] tokens saved ≈ N` (or `[trail]`) footers in `s`, and how many there are.
fn footers(s: &str) -> (u64, u64) {
    let (mut calls, mut saved) = (0, 0);
    for (i, _) in s.match_indices('[') {
        let rest = &s[i + 1..];
        let Some(rest) = BRANDS
            .iter()
            .find_map(|b| rest.strip_prefix(b)?.strip_prefix("] tokens saved ≈ "))
        else {
            continue;
        };
        let digits = &rest[..rest.len()
            - rest
                .trim_start_matches(|c: char| c.is_ascii_digit() || c == ',')
                .len()];
        if !digits.is_empty() {
            calls += 1;
            saved = (js_number(digits) as u64).saturating_add(saved);
        }
    }
    (calls, saved)
}

/// The number a tally starting at `s` gives, as `graft saved ~12.4k tokens` reads: the pattern
/// `(graft|trail)\s+saved\s*[~≈]?\s*([\d,.]+)\s*(k|m)?\s*tok`, case aside.
fn tally_at(s: &str) -> Option<f64> {
    let rest = BRANDS.iter().find_map(|b| strip_word(s, b))?;
    let after = rest.trim_start_matches(js_space);
    if after.len() == rest.len() {
        return None;
    }
    let rest = strip_word(after, "saved")?.trim_start_matches(js_space);
    let rest = rest
        .strip_prefix(['~', '≈'])
        .unwrap_or(rest)
        .trim_start_matches(js_space);
    let digits = rest.len()
        - rest
            .trim_start_matches(|c: char| c.is_ascii_digit() || c == ',' || c == '.')
            .len();
    if digits == 0 {
        return None;
    }
    let (number, rest) = rest.split_at(digits);
    let rest = rest.trim_start_matches(js_space);
    let unit = rest.chars().next().map(|c| c.to_ascii_lowercase());
    let scale = match unit {
        Some('k') if strip_word(rest[1..].trim_start_matches(js_space), "tok").is_some() => 1e3,
        Some('m') if strip_word(rest[1..].trim_start_matches(js_space), "tok").is_some() => 1e6,
        _ => {
            strip_word(rest, "tok")?;
            1.0
        }
    };
    Some(js_number(number) * scale)
}

/// Whether `window` holds `\d+\s*call`, case aside.
fn names_calls(window: &str) -> bool {
    window.char_indices().any(|(i, c)| {
        c.is_ascii_digit()
            && strip_word(
                window[i..]
                    .trim_start_matches(|c: char| c.is_ascii_digit())
                    .trim_start_matches(js_space),
                "call",
            )
            .is_some()
    })
}

/// The first tally in a reply and whether the 60 UTF-16 units from its start name the call count.
fn tally(text: &str) -> Option<(f64, bool)> {
    text.char_indices().find_map(|(i, _)| {
        let said = tally_at(&text[i..])?;
        let mut units = 0;
        let window: String = text[i..]
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= TALLY_WINDOW
            })
            .collect();
        Some((said, names_calls(&window)))
    })
}

/// A message's text: the string itself, or its text parts joined by newlines.
fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| match p.get("type") {
                Some(t) if t == "text" => p.get("text").and_then(Value::as_str).unwrap_or(""),
                _ => "",
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// A prompt the person typed: a user message that is not a tool result, a subagent's or meta.
fn is_user_prompt(o: &Value) -> bool {
    if o.get("type") != Some(&json!("user"))
        || truthy(o.get("isSidechain"))
        || truthy(o.get("isMeta"))
    {
        return false;
    }
    match o.get("message").and_then(|m| m.get("content")) {
        Some(Value::String(_)) => true,
        Some(Value::Array(parts)) => !parts
            .iter()
            .any(|p| p.get("type") == Some(&json!("tool_result"))),
        _ => false,
    }
}

/// The turns of one transcript that used the tool.
fn turns_in(text: &str, turns: &mut Vec<Turn>) {
    let mut turn: Option<Turn> = None;
    for line in text.split('\n') {
        let Ok(o) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // A subagent's prose is not what the person read.
        if truthy(o.get("isSidechain")) {
            continue;
        }
        if is_user_prompt(&o) {
            turns.extend(turn.replace(Turn::default()).filter(|t| t.calls > 0));
            continue;
        }
        let Some(t) = turn.as_mut() else { continue };
        let content = o.get("message").and_then(|m| m.get("content"));
        if o.get("type") == Some(&json!("user")) {
            // A tool result in the user role.
            if let Some(content) = content.filter(|c| !c.is_null()) {
                let (calls, saved) = footers(&content.to_string());
                t.calls += calls;
                t.saved = t.saved.saturating_add(saved);
            }
        }
        if o.get("type") == Some(&json!("assistant"))
            && let Some((said, stated)) = tally(&text_of(content))
        {
            (t.said, t.stated_calls) = (Some(said), stated);
        }
    }
    turns.extend(turn.filter(|t| t.calls > 0));
}

/// The median, the 2 middle values' mean rounded half up as `Math.round` does.
fn median(mut ns: Vec<u64>) -> u64 {
    if ns.is_empty() {
        return 0;
    }
    ns.sort_unstable();
    let mid = ns.len() / 2;
    if ns.len() % 2 == 1 {
        ns[mid]
    } else {
        (ns[mid - 1] + ns[mid]).div_ceil(2)
    }
}

/// `Number(v.toFixed(1))` as JSON: an exact tie rounds up, not to even, and a whole number has no `.0`.
fn fixed1(v: f64) -> Value {
    let k = v * 20.0;
    let tie = k.fract() == 0.0 && k % 2.0 == 1.0 && k % 5.0 == 0.0 && k / 20.0 == v;
    let r: f64 = if tie {
        (k + 1.0) / 20.0
    } else {
        format!("{v:.1}").parse().unwrap_or(v)
    };
    if r.fract() == 0.0 {
        return json!(r as u64);
    }
    json!(r)
}

/// The report over every `.jsonl` file in `dir`.
pub fn report(dir: &std::path::Path) -> Result<Value, String> {
    let files: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| format!("cannot read {}: {e}", dir.display()))?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().ends_with(".jsonl"))
        })
        .collect();
    let mut turns = Vec::new();
    for file in &files {
        let bytes = fs::read(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        turns_in(&String::from_utf8_lossy(&bytes), &mut turns);
    }
    let said: Vec<&Turn> = turns.iter().filter(|t| t.said.is_some()).collect();
    let outliers: Vec<u64> = turns
        .iter()
        .map(|t| t.saved)
        .filter(|s| *s >= IMPLAUSIBLE_TOKENS)
        .collect();
    let (mut exact, mut over, mut under) = (0, 0, 0);
    for t in said.iter().filter(|t| t.saved > 0) {
        let r = t.said.unwrap_or(f64::NAN) / t.saved as f64;
        if (0.9..=1.1).contains(&r) {
            exact += 1;
        } else if r > 1.1 {
            over += 1;
        } else {
            under += 1;
        }
    }
    let pct = if turns.is_empty() {
        json!(0)
    } else {
        fixed1(said.len() as f64 / turns.len() as f64 * 100.0)
    };
    Ok(json!({
        "transcripts": files.len(),
        "graft_turns": turns.len(),
        "reported": said.len(),
        "silent": turns.len() - said.len(),
        "reported_pct": pct,
        "stated_call_count": said.iter().filter(|t| t.stated_calls).count(),
        "median_saved_per_turn": median(turns.iter().map(|t| t.saved).filter(|s| *s < IMPLAUSIBLE_TOKENS).collect()),
        "fidelity": { "exact": exact, "over": over, "under": under },
        "implausible_turns": outliers.len(),
        "implausible_max": outliers.iter().max().copied().unwrap_or(0),
    }))
}

/// `n` with commas between thousands, as `toLocaleString` prints it in English.
fn grouped(n: &Value) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The report as lines for a reader.
pub fn render(r: &Value, dir: &str) -> String {
    let f = &r["fidelity"];
    let mut out = format!("transcripts scanned:      {}  ({dir})\n", r["transcripts"]);
    out += &format!("turns that used graft:    {}\n", r["graft_turns"]);
    out += &format!(
        "  ...reported a tally:    {}  ({}%)\n",
        r["reported"], r["reported_pct"]
    );
    out += &format!("  ...silent:              {}\n", r["silent"]);
    out += &format!(
        "  ...named the call count {}/{}\n",
        r["stated_call_count"], r["reported"]
    );
    out += &format!(
        "median saved per turn:    {} tok\n",
        grouped(&r["median_saved_per_turn"])
    );
    out += &format!(
        "reported number vs footer sum (±10%): exact {} · over {} · under {}\n",
        f["exact"], f["over"], f["under"]
    );
    if r["implausible_turns"] != 0 {
        out += &format!(
            "\n⚠ {} turn(s) claim ≥{} tokens saved (max {}) — an estimator artifact, excluded from the median. See savingsFor() in src/context/savings.ts.\n",
            r["implausible_turns"],
            grouped(&json!(IMPLAUSIBLE_TOKENS)),
            grouped(&r["implausible_max"])
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_percentage_rounds_as_to_fixed_1_does() {
        // Node 26: [0.25, 12.25, 0.15, 0.75, 99.95, 100 / 3].map(v => Number(v.toFixed(1))).
        let got: Vec<Value> = [0.25, 12.25, 0.15, 0.75, 99.95, 100.0 / 3.0]
            .into_iter()
            .map(fixed1)
            .collect();
        assert_eq!(
            got,
            [
                json!(0.3),
                json!(12.3),
                json!(0.1),
                json!(0.8),
                json!(100),
                json!(33.3)
            ]
        );
    }

    #[test]
    fn an_even_median_rounds_half_up() {
        assert_eq!(median(vec![3, 1, 2, 4]), 3);
        assert_eq!(median(vec![]), 0);
    }

    #[test]
    fn a_tally_reads_its_scale_and_refuses_what_is_not_one() {
        assert_eq!(tally("graft saved 1.2m tokens"), Some((1.2e6, false)));
        assert_eq!(tally("graft saved ~12.4K tokens"), Some((12_400.0, false)));
        for no in [
            "graftsaved 5 tokens",
            "grafts saved 5 tokens",
            "graft said 5 tokens",
            "graft saved ~ tokens",
            "graft saved 5 things",
            "graft saved 5k things",
            "graft saved 5m",
        ] {
            assert_eq!(tally(no), None, "{no}");
        }
    }

    #[test]
    fn a_footer_of_only_commas_counts_as_zero() {
        assert_eq!(footers("[graft] tokens saved ≈ ,"), (1, 0));
        assert_eq!(footers("[graft] tokens saved ≈ x"), (0, 0));
        assert_eq!(js_number(""), 0.0);
        assert!(js_number("1.2.3").is_nan());
    }

    #[test]
    fn javascript_truthiness_and_message_text() {
        let truthy_of = |v: Value| truthy(Some(&v));
        assert!(!truthy(None) && !truthy_of(json!(null)) && !truthy_of(json!(false)));
        assert!(!truthy_of(json!(0)) && !truthy_of(json!("")));
        assert!(truthy_of(json!(1)) && truthy_of(json!("x")) && truthy_of(json!([])));
        assert_eq!(text_of(Some(&json!(5))), "");
        assert_eq!(text_of(None), "");
        let parts = json!([{"type": "text", "text": "a"}, {"type": "image"}, {"type": "text", "text": "b"}]);
        assert_eq!(text_of(Some(&parts)), "a\n\nb");
        assert!(!is_user_prompt(&json!({"type": "user", "message": {}})));
        assert!(is_user_prompt(
            &json!({"type": "user", "message": {"content": "hi"}})
        ));
    }
}
