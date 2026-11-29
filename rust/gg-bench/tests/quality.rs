//! `graph-quality` against the reports `scripts/graph-quality.mjs` printed for the same graphs,
//! kept beside them in tests/fixtures/graph-quality.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/graph-quality");

fn graph_quality(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_gg-bench"))
        .arg("graph-quality")
        .args(args)
        .current_dir(FIXTURES)
        .output()
        .unwrap()
}

/// What the JavaScript script printed, with any line endings a Windows checkout added removed.
fn expected(name: &str) -> String {
    fs::read_to_string(Path::new(FIXTURES).join(name))
        .unwrap()
        .replace("\r\n", "\n")
}

fn stdout(out: &Output) -> String {
    String::from_utf8(out.stdout.clone()).unwrap()
}

#[test]
fn the_report_matches_the_scripts_for_a_clean_and_a_broken_graph() {
    for graph in ["clean", "broken"] {
        let file = format!("{graph}.json");
        let text = graph_quality(&[&file]);
        assert_eq!(stdout(&text), expected(&format!("{graph}.report.txt")));
        assert!(
            text.status.success(),
            "{graph}: without --strict it exits 0"
        );
        let json = graph_quality(&[&file, "--json"]);
        assert_eq!(stdout(&json), expected(&format!("{graph}.report.json")));
    }
}

#[test]
fn strict_fails_only_a_graph_that_breaks_an_invariant() {
    assert_eq!(
        graph_quality(&["clean.json", "--strict"]).status.code(),
        Some(0)
    );
    let broken = graph_quality(&["broken.json", "--strict"]);
    assert_eq!(broken.status.code(), Some(1));
    assert_eq!(stdout(&broken), expected("broken.report.txt"));
}

#[test]
fn a_repository_folder_is_read_through_its_graft_graph() {
    let out = graph_quality(&["repo", "--json"]);
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let graph = Path::new("repo")
        .join("graft")
        .join(".graph")
        .join("wiring.json");
    assert_eq!(report["graph"], graph.display().to_string());
    let clean: serde_json::Value = serde_json::from_str(&expected("clean.report.json")).unwrap();
    assert_eq!(report["byKind"], clean["byKind"]);
}

#[test]
fn a_missing_graph_exits_2_with_how_to_build_one() {
    for missing in ["nothing.json", "no-repo"] {
        let out = graph_quality(&[missing]);
        assert_eq!(out.status.code(), Some(2));
        assert_eq!(
            String::from_utf8(out.stderr).unwrap(),
            format!("no graph found at {missing} (run `graft build` first)\n")
        );
    }
}
