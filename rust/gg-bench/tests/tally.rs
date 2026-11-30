//! `tally-audit` against the reports `scripts/tally-audit.mjs` printed for the same transcripts,
//! kept beside them in tests/fixtures/tally-audit. `trail/` is `graft/` under the newer name,
//! which the script did not read.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tally-audit");

fn tally_audit(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_gg-bench"))
        .arg("tally-audit")
        .args(args)
        .current_dir(dir)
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
fn the_report_matches_the_scripts() {
    // graft/ holds a reported, a silent, an over and a not-a-number tally, a call count past the
    // 60 UTF-16 units after a tally, subagent lines, a meta message and a turn past 1,000,000.
    let text = tally_audit(Path::new(FIXTURES), &["graft"]);
    assert_eq!(stdout(&text), expected("graft.report.txt"));
    let json = tally_audit(Path::new(FIXTURES), &["graft", "--json"]);
    assert_eq!(stdout(&json), expected("graft.report.json"));
    for out in [text, json] {
        assert!(out.status.success() && out.stderr.is_empty());
    }
}

#[test]
fn trail_footers_and_tallies_count_as_graft_ones_do() {
    let json = tally_audit(Path::new(FIXTURES), &["trail", "--json"]);
    assert_eq!(stdout(&json), expected("graft.report.json"));
    let text = tally_audit(Path::new(FIXTURES), &["trail"]);
    assert_eq!(
        stdout(&text),
        expected("graft.report.txt").replace("(graft)", "(trail)")
    );
}

#[test]
fn a_missing_folder_exits_1() {
    let out = tally_audit(Path::new(FIXTURES), &["nowhere"]);
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8(out.stderr).unwrap(),
        "no transcripts at nowhere\n"
    );
    assert!(out.stdout.is_empty());
}

#[test]
fn the_default_folder_is_claude_codes_for_the_current_directory() {
    // An underscore and a space, which Claude Code's folder name turns into '-' as it does
    // every character that is not an ASCII letter or digit (a drive's ':' and '\' included).
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::Builder::new().prefix("a_b c").tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_gg-bench"))
        .arg("tally-audit")
        .current_dir(cwd.path())
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .output()
        .unwrap();
    let slug: String = cwd
        .path()
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let dir = home.path().join(".claude").join("projects");
    let want = dir.join(&slug).display().to_string();
    assert_eq!(
        String::from_utf8(out.stderr).unwrap(),
        format!("no transcripts at {want}\n")
    );
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn a_file_where_the_folder_should_be_exits_1() {
    let out = tally_audit(Path::new(FIXTURES), &["graft.report.txt"]);
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(
        err.starts_with("tally-audit: cannot read graft.report.txt"),
        "{err}"
    );
    assert!(out.stdout.is_empty());
}
