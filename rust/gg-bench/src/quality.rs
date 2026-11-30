//! `graph-quality`: the shape of a built graph (`wiring.json`) and the structural invariants it
//! must always hold, with no outside oracle. `src/graph/invariants.ts` checks the same rules
//! inside the tool; this reads the file straight off disk, so it works when `dist/` is stale.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::run::{normal, read_json};

const KINDS: [&str; 12] = [
    "file",
    "class",
    "function",
    "method",
    "interface",
    "type",
    "enum",
    "struct",
    "module",
    "constant",
    "variable",
    "resource",
];
const RELATIONS: [&str; 6] = [
    "contains",
    "calls",
    "imports",
    "references",
    "implements",
    "extends",
];
const CONFIDENCE: [&str; 4] = ["lsp_resolved", "lsp_dispatch", "extracted", "inferred"];

/// The graph file a path names: a `.json` file as given, or a repository's `graft/.graph/wiring.json`
/// or `graft/wiring.json`.
pub fn find(arg: &str) -> Option<PathBuf> {
    if arg.ends_with(".json") {
        return Some(PathBuf::from(arg)).filter(|p| p.exists());
    }
    // Normalised, as the script's `path.join` gave it: `.` reads `graft/...`, `x/../repo` reads `repo/...`.
    let dir = normal(&Path::new(arg).join("graft"));
    [
        dir.join(".graph").join("wiring.json"),
        dir.join("wiring.json"),
    ]
    .into_iter()
    .find(|p| p.exists())
}

/// A JSON value as JavaScript's template strings print it; `undefined` for a missing one.
fn text(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// Counts in first-seen order, as a JavaScript `Map` keeps them: a missing field and the string
/// `"undefined"` are different keys.
fn bump<'a>(counts: &mut Vec<(Option<&'a Value>, u64)>, key: Option<&'a Value>) {
    match counts.iter_mut().find(|(k, _)| *k == key) {
        Some((_, n)) => *n += 1,
        None => counts.push((key, 1)),
    }
}

/// The counts as `Object.fromEntries` gives them: a key printed twice keeps its first place and
/// its last count, and array-index keys ('2') come first in numeric order.
fn object(counts: Vec<(Option<&Value>, u64)>) -> Value {
    let mut map = Map::new();
    for (k, n) in counts {
        map.insert(text(k), json!(n));
    }
    let index = |k: &str| {
        k.parse::<u32>()
            .ok()
            .filter(|i| *i != u32::MAX && i.to_string() == k)
    };
    let (mut first, rest): (Vec<_>, Vec<_>) =
        map.into_iter().partition(|(k, _)| index(k).is_some());
    first.sort_by_key(|(k, _)| index(k));
    Value::Object(first.into_iter().chain(rest).collect())
}

/// A whole percentage, or null when there is nothing to divide by.
fn percent(part: usize, whole: usize) -> Value {
    if whole == 0 {
        return Value::Null;
    }
    #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
    let pct = (part as f64 / whole as f64 * 100.0).round() as u64;
    json!(pct)
}

/// A name JavaScript reads as empty: missing, falsy, or only whitespace.
fn empty_name(name: Option<&Value>) -> bool {
    match name {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::String(s)) => s.trim_matches(js_space).is_empty(),
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(_) => false,
    }
}

/// What JavaScript's `trim` strips (WhiteSpace and LineTerminator): Unicode's White_Space, which
/// Rust's `trim` uses, without U+0085 and with U+FEFF.
fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// A `Lx-Ly` span's problem, if it has one.
fn span_problem(span: Option<&Value>, id: &str) -> Option<String> {
    let shown = text(span.filter(|s| !s.is_null()).or(Some(&json!(""))));
    let bounds = shown
        .strip_prefix('L')
        .and_then(|rest| rest.split_once("-L"))
        .filter(|(a, b)| {
            [a, b]
                .iter()
                .all(|d| !d.is_empty() && d.bytes().all(|c| c.is_ascii_digit()))
        });
    match bounds {
        None => Some(format!("bad span '{}': {id}", text(span))),
        Some((a, b)) if a.parse::<f64>().ok() > b.parse::<f64>().ok() => {
            Some(format!("inverted span {shown}: {id}"))
        }
        Some(_) => None,
    }
}

/// A node id or edge end as a set key: its JSON text, or `undefined` when missing.
fn key(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), Value::to_string)
}

/// The invariants' findings: every problem, dangling edges, self-loop calls and unresolved
/// external targets.
struct Findings {
    problems: Vec<String>,
    dangling: usize,
    self_loops: usize,
    unresolved_external: usize,
}

fn node_problems(nodes: &[Value], problems: &mut Vec<String>) {
    let mut seen = HashSet::new();
    for n in nodes {
        let id = text(n.get("id"));
        if !seen.insert(key(n.get("id"))) {
            problems.push(format!("dup id: {id}"));
        }
        if empty_name(n.get("name")) {
            problems.push(format!("empty name: {id}"));
        }
        let kind = n.get("kind");
        if !kind
            .and_then(Value::as_str)
            .is_some_and(|k| KINDS.contains(&k))
        {
            problems.push(format!("bad kind '{}': {id}", text(kind)));
        }
        problems.extend(span_problem(n.get("span"), &id));
    }
}

fn findings(nodes: &[Value], edges: &[Value], ids: &HashSet<String>) -> Findings {
    let mut f = Findings {
        problems: Vec::new(),
        dangling: 0,
        self_loops: 0,
        unresolved_external: 0,
    };
    node_problems(nodes, &mut f.problems);
    for e in edges {
        let (relation, confidence) = (e.get("relation"), e.get("confidence"));
        if !relation
            .and_then(Value::as_str)
            .is_some_and(|r| RELATIONS.contains(&r))
        {
            f.problems
                .push(format!("bad relation '{}'", text(relation)));
        }
        if !confidence
            .and_then(Value::as_str)
            .is_some_and(|c| CONFIDENCE.contains(&c))
        {
            f.problems
                .push(format!("bad confidence '{}'", text(confidence)));
        }
        let (source, target) = (e.get("source"), e.get("target"));
        if !ids.contains(&key(source)) {
            f.problems
                .push(format!("dangling source: {}", text(source)));
            f.dangling += 1;
        }
        // An import specifier, bare heritage name or unresolved annotation type may stay a
        // string; only calls and contains must point at real nodes.
        if !ids.contains(&key(target)) {
            if matches!(
                relation.and_then(Value::as_str),
                Some("imports" | "extends" | "implements" | "references")
            ) {
                f.unresolved_external += 1;
            } else {
                let (r, s, t) = (text(relation), text(source), text(target));
                f.problems.push(format!("dangling {r} target: {s} → {t}"));
                f.dangling += 1;
            }
        }
        if e["relation"] == "calls" && source == target {
            f.self_loops += 1;
        }
    }
    f
}

/// The symbols (nodes other than files) with no edge but `contains` touching them.
fn orphans(symbols: &[&Value], edges: &[Value], ids: &HashSet<String>) -> usize {
    let mut with_edge = HashSet::new();
    for e in edges.iter().filter(|e| e["relation"] != "contains") {
        with_edge.insert(key(e.get("source")));
        let target = key(e.get("target"));
        if ids.contains(&target) {
            with_edge.insert(target);
        }
    }
    symbols
        .iter()
        .filter(|n| !with_edge.contains(&key(n.get("id"))))
        .count()
}

/// The graph's nodes and edges. A missing or null list is empty, as in the script; a null graph,
/// any other non-list or a null element made the script throw, so it must not pass as an empty
/// graph. Any other element that is not an object, which the script read as one with no fields, is
/// refused too.
fn lists<'a>(graph: &'a Value, path: &Path) -> Result<(&'a [Value], &'a [Value]), String> {
    let not_a_graph = |why: &str| format!("{} is not a graph: {why}", path.display());
    if graph.is_null() {
        return Err(not_a_graph("it holds null"));
    }
    let list = |name: &str| match &graph[name] {
        Value::Null => Ok(&[][..]),
        Value::Array(items) if items.iter().all(Value::is_object) => Ok(items.as_slice()),
        _ => Err(not_a_graph(&format!("{name} is not a list of objects"))),
    };
    Ok((list("nodes")?, list("edges")?))
}

/// The report for the graph at `path`.
pub fn report(path: &Path) -> Result<Value, String> {
    let graph: Value = read_json(path)?;
    let (nodes, edges) = lists(&graph, path)?;
    let ids: HashSet<String> = nodes.iter().map(|n| key(n.get("id"))).collect();
    let unknown = json!("?");
    let (mut by_kind, mut by_origin, mut by_rel, mut by_conf) = (vec![], vec![], vec![], vec![]);
    for n in nodes {
        bump(&mut by_kind, n.get("kind"));
        let origin = n.get("origin").filter(|o| !o.is_null());
        bump(&mut by_origin, Some(origin.unwrap_or(&unknown)));
    }
    for e in edges {
        bump(&mut by_rel, e.get("relation"));
        bump(&mut by_conf, e.get("confidence"));
    }
    by_kind.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    let f = findings(nodes, edges, &ids);
    let calls: Vec<&Value> = edges.iter().filter(|e| e["relation"] == "calls").collect();
    let resolved = calls
        .iter()
        .filter(|e| ids.contains(&key(e.get("target"))))
        .count();
    let symbols: Vec<&Value> = nodes.iter().filter(|n| n["kind"] != "file").collect();
    let orphans = orphans(&symbols, edges, &ids);
    Ok(json!({
        "graph": path.display().to_string(),
        "nodes": nodes.len(),
        "symbolNodes": symbols.len(),
        "edges": edges.len(),
        "byKind": object(by_kind),
        "byOrigin": object(by_origin),
        "byRelation": object(by_rel),
        "byConfidence": object(by_conf),
        "resolution": {
            "calls": calls.len(),
            "resolvedToNode": resolved,
            "resolvedPct": percent(resolved, calls.len()),
            "unresolvedExternalImports": f.unresolved_external,
        },
        "connectivity": { "orphanSymbolNodes": orphans, "orphanPct": percent(orphans, symbols.len()) },
        "invariants": {
            "ok": f.problems.is_empty(),
            "danglingEdges": f.dangling,
            "selfLoopCalls": f.self_loops,
            "violations": f.problems.len(),
            "sample": f.problems.into_iter().take(15).collect::<Vec<_>>(),
        },
    }))
}

/// The report as lines for a reader.
pub fn render(p: &Value) -> String {
    let pairs = |name: &str| {
        p[name]
            .as_object()
            .unwrap_or(&Map::new())
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let (r, c, i) = (&p["resolution"], &p["connectivity"], &p["invariants"]);
    let mut out = format!("graph-quality — {}\n", text(Some(&p["graph"])));
    out += &format!(
        "  nodes {} ({} symbols) · edges {}\n",
        p["nodes"], p["symbolNodes"], p["edges"]
    );
    out += &format!("  kinds:      {}\n", pairs("byKind"));
    out += &format!("  origin:     {}\n", pairs("byOrigin"));
    out += &format!("  relations:  {}\n", pairs("byRelation"));
    out += &format!("  confidence: {}\n", pairs("byConfidence"));
    out += &format!(
        "  calls resolved: {}/{} ({}%)\n",
        r["resolvedToNode"], r["calls"], r["resolvedPct"]
    );
    out += &format!(
        "  orphan symbols: {}/{} ({}%)\n",
        c["orphanSymbolNodes"], p["symbolNodes"], c["orphanPct"]
    );
    if i["ok"] == true {
        out += "  INVARIANTS: OK ✓\n";
    } else {
        out += &format!(
            "  INVARIANTS: FAIL ✗ ({} violations, {} dangling)\n",
            i["violations"], i["danglingEdges"]
        );
        for s in i["sample"].as_array().into_iter().flatten() {
            out += &format!("     - {}\n", text(Some(s)));
        }
    }
    if i["selfLoopCalls"] != 0 {
        out += &format!("  note: {} self-loop calls\n", i["selfLoopCalls"]);
    }
    out
}
