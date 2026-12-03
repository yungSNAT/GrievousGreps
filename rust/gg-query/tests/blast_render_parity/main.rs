//! Parity of `blast::render` with `src/blast/render.ts` on hand-built reports.
//!
//! Each case's report is serialised to `tests/fixtures/render/<case>.report.json`;
//! `parity/render-parity.ts --record` renders that JSON with the TypeScript
//! `markdownReport`, `textReport` and `mermaidDiagram` into `<case>.md`, `<case>.txt`
//! and `<case>.mmd` (no `.mmd` when TypeScript draws no diagram). Owners' `last`
//! lies in the future, so both sides label it 'today' whatever the clock says.

mod cases;

use std::fs;
use std::path::Path;

use cases::{cases, empty_report, fixtures, full_case, module, sym};
use gg_query::blast::render::{markdown_report, mermaid_diagram, text_report};

fn read(path: &Path) -> String {
    fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
        .replace("\r\n", "\n")
}

#[test]
fn reports_serialise_to_the_recorded_json() {
    for (name, report) in cases() {
        let json = format!(
            "{}\n",
            serde_json::to_string_pretty(&report).expect("serialise report")
        );
        assert_eq!(
            json,
            read(&fixtures().join(format!("{name}.report.json"))),
            "{name}: report JSON changed; write each case's JSON from `cases()` with \
             serde_json::to_string_pretty, then rerun parity/render-parity.ts --record"
        );
    }
}

#[test]
fn markdown_matches_typescript() {
    let root = fixtures().join("root");
    for (name, report) in cases() {
        let golden = read(&fixtures().join(format!("{name}.md")));
        assert_eq!(markdown_report(&report, Some(&root)), golden, "{name}.md");
    }
}

#[test]
fn text_matches_typescript() {
    for (name, report) in cases() {
        let golden = read(&fixtures().join(format!("{name}.txt")));
        assert_eq!(text_report(&report), golden, "{name}.txt");
    }
}

#[test]
fn mermaid_matches_typescript() {
    for (name, report) in cases() {
        let path = fixtures().join(format!("{name}.mmd"));
        let golden = path.exists().then(|| read(&path));
        assert_eq!(mermaid_diagram(&report), golden, "{name}.mmd");
    }
}

#[test]
fn markdown_without_root_quotes_no_evidence() {
    let md = markdown_report(&full_case(), None);
    assert!(md.contains("- `src/user.ts:L1-L4` — useTotal (calls, depth 1)"));
    assert!(!md.contains("  ```"), "a quote without a root:\n{md}");
}

/// The TypeScript renderer counts the symbol it stops at, so it reports one fewer
/// when the cap falls inside an area; Rust counts the symbols it left out.
#[test]
fn markdown_counts_every_symbol_past_the_cap() {
    let mut r = empty_report("main...HEAD", 1);
    r.modules = vec![
        module(
            "Big",
            &["src/big.ts"],
            (1..=63)
                .map(|i| sym(&format!("b{i}"), "src/big.ts", &format!("L{i}"), 1, false))
                .collect(),
            &[],
            None,
        ),
        module(
            "Next",
            &["src/next.ts"],
            vec![sym("n", "src/next.ts", "L1", 1, false)],
            &[],
            None,
        ),
    ];
    let md = markdown_report(&r, None);
    assert!(md.contains("b60 (calls"), "60th symbol missing:\n{md}");
    assert!(!md.contains("b61 (calls"), "61st symbol listed:\n{md}");
    assert!(!md.contains("**Next**"), "area after the cap listed:\n{md}");
    assert!(md.contains("…4 further symbols not listed."), "{md}");
}

/// Exactly 60 symbols fill the cap and hide none, so no 'further' line follows. TypeScript
/// prints '…0 further symbols not listed.' here (it counts the symbol it stops at, as above).
#[test]
fn markdown_lists_exactly_sixty_symbols_without_a_further_line() {
    let mut r = empty_report("main...HEAD", 1);
    r.modules = vec![
        module(
            "Big",
            &["src/big.ts"],
            (1..=59)
                .map(|i| sym(&format!("b{i}"), "src/big.ts", &format!("L{i}"), 1, false))
                .collect(),
            &[],
            None,
        ),
        module(
            "Next",
            &["src/next.ts"],
            vec![sym("n", "src/next.ts", "L1", 1, false)],
            &[],
            None,
        ),
    ];
    let md = markdown_report(&r, None);
    assert!(md.contains("b59 (calls"), "59th symbol missing:\n{md}");
    assert!(md.contains("**Next**"), "second area missing:\n{md}");
    assert!(!md.contains("further symbol"), "{md}");
}
