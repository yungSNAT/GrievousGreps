//! `graph-quality` against the reports `scripts/graph-quality.mjs` printed for the same graphs,
//! kept beside them in tests/fixtures/graph-quality.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/graph-quality");

fn graph_quality(args: &[&str]) -> Output {
    graph_quality_in(FIXTURES, args)
}

fn graph_quality_in(dir: &str, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_gg-bench"))
        .arg("graph-quality")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap()
}

/// The `graph` field of the `--json` report.
fn graph_field(out: &Output) -> String {
    assert!(out.status.success());
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    report["graph"].as_str().unwrap().to_owned()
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
    // quirks.json: names of only U+FEFF (empty to JavaScript) and only U+0085 (not), numeric
    // keys JavaScript lists first, and a missing confidence beside a literal "undefined" one.
    for graph in ["clean", "broken", "quirks", "empty"] {
        let file = format!("{graph}.json");
        let text = graph_quality(&[&file]);
        assert_eq!(stdout(&text), expected(&format!("{graph}.report.txt")));
        assert!(
            text.status.success(),
            "{graph}: without --strict it exits 0"
        );
        let json = graph_quality(&[&file, "--json"]);
        assert_eq!(stdout(&json), expected(&format!("{graph}.report.json")));
        assert!(json.status.success(), "{graph}: --json exits 0");
        assert!(text.stderr.is_empty() && json.stderr.is_empty(), "{graph}");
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
fn a_repository_path_is_normalised_as_nodes_path_join_does() {
    let repo = format!("{FIXTURES}/repo");
    let dot = Path::new("graft").join(".graph").join("wiring.json");
    for args in [&["--json"][..], &[".", "--json"]] {
        assert_eq!(
            graph_field(&graph_quality_in(&repo, args)),
            dot.display().to_string()
        );
    }
    let text = stdout(&graph_quality_in(&repo, &[]));
    assert_eq!(
        text.lines().next().unwrap(),
        format!("graph-quality — {}", dot.display())
    );
    let up = Path::new("repo")
        .join("graft")
        .join(".graph")
        .join("wiring.json");
    assert_eq!(
        graph_field(&graph_quality(&["missing/../repo", "--json"])),
        up.display().to_string()
    );
    // A leading `..` stays, as it does in `path.join`.
    let above = Path::new("..")
        .join("legacy")
        .join("graft")
        .join("wiring.json");
    assert_eq!(
        graph_field(&graph_quality_in(&repo, &["../legacy", "--json"])),
        above.display().to_string()
    );
}

#[test]
fn a_repository_with_only_the_older_graft_wiring_json_is_read() {
    let legacy = Path::new("legacy").join("graft").join("wiring.json");
    assert_eq!(
        graph_field(&graph_quality(&["legacy", "--json"])),
        legacy.display().to_string()
    );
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

/// Runs `graph-quality --strict` on a file holding `text` and returns its exit code and stderr.
fn on_graph(text: &str) -> (Option<i32>, String) {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("graph.json");
    fs::write(&file, text).unwrap();
    let out = graph_quality(&[file.to_str().unwrap(), "--strict"]);
    (out.status.code(), String::from_utf8(out.stderr).unwrap())
}

#[test]
fn a_graph_that_cannot_be_read_exits_1_and_says_so() {
    let (code, stderr) = on_graph(r#"{"nodes":"#);
    assert_eq!(code, Some(1));
    assert!(
        stderr.starts_with("graph-quality: cannot read "),
        "{stderr}"
    );
}

#[test]
fn a_graph_that_is_not_lists_of_objects_exits_1_not_an_empty_pass() {
    let cases = [
        ("null", "it holds null"),
        (
            r#"{"nodes":{},"edges":[]}"#,
            "nodes is not a list of objects",
        ),
        (
            r#"{"nodes":[],"edges":"x"}"#,
            "edges is not a list of objects",
        ),
        (
            r#"{"nodes":[null],"edges":[]}"#,
            "nodes is not a list of objects",
        ),
    ];
    for (graph, why) in cases {
        let (code, stderr) = on_graph(graph);
        assert_eq!(code, Some(1), "{graph}");
        assert!(
            stderr.starts_with("graph-quality: ")
                && stderr.ends_with(&format!(" is not a graph: {why}\n")),
            "{graph}: {stderr}"
        );
    }
}
