//! Blast, owners, token budget, and brand switching parity tests.

use std::fs;
use std::path::Path;
use std::process::Command as StdCommand;

use gg_query::blast::diff::{ChangeStatus, ChangedFile, changed_files};
use gg_query::blast::owners::{Owner, diff_authors, owners_for};
use gg_query::blast::render::markdown_report;
use gg_query::blast::types::{
    BlastReport, ChangedArea, Impacted, ImpactedModule, LabelSource, Seed, TestReach, TestSignal,
};
use gg_query::blast::{BlastOptions, compute_blast_report};
use gg_query::freshness::sha256_hex;
use gg_query::store::GraphStore;
use snapbox::cmd::{Command, cargo_bin};
use tempfile::tempdir;

fn run_git(repo: &Path, args: &[&str]) {
    let out = StdCommand::new("git")
        .args(args)
        .current_dir(repo)
        .output()
        .expect("git command");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_git(repo: &Path) {
    run_git(repo, &["init", "-q", "-b", "main"]);
    run_git(repo, &["config", "user.name", "Alice Author"]);
    run_git(
        repo,
        &["config", "user.email", "111+alice@users.noreply.github.com"],
    );
}

fn write_graph(ctx: &Path, json: &serde_json::Value) {
    let gdir = ctx.join(".graph");
    fs::create_dir_all(&gdir).expect("mkdir .graph");
    fs::write(gdir.join("wiring.json"), json.to_string()).expect("write wiring.json");
}

fn write_fingerprint(ctx: &Path, files: &[(&str, &Path)]) {
    let cache = ctx.join(".cache");
    fs::create_dir_all(&cache).expect("mkdir .cache");
    let mut map = serde_json::Map::new();
    for &(rel, abs) in files {
        let meta = fs::metadata(abs).expect("stat file");
        let dur = meta
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        let mtime_ms = (dur.as_secs() as f64) * 1000.0 + (dur.subsec_nanos() as f64) / 1_000_000.0;
        let bytes = fs::read(abs).expect("read file");
        let hash = sha256_hex(&bytes);
        map.insert(
            rel.to_string(),
            serde_json::json!([meta.len(), mtime_ms, hash]),
        );
    }
    let fp = serde_json::json!({
        "version": 1,
        "extractor": "test",
        "files": map
    });
    fs::write(cache.join("fingerprint.test.json"), fp.to_string()).expect("write fingerprint");
}

fn setup_owners_left_behind_repo() -> tempfile::TempDir {
    let tmp = tempdir().expect("tempdir");
    let repo = tmp.path();
    fs::create_dir_all(repo.join("src")).expect("mkdir src");
    fs::create_dir_all(repo.join("test")).expect("mkdir test");
    fs::write(repo.join(".gitignore"), "graft/\n").expect("write gitignore");

    let math = repo.join("src/math.ts");
    let caller = repo.join("src/caller.ts");
    let test_file = repo.join("test/caller.test.ts");
    fs::write(
        &math,
        "export function compute(x: number): number {\n  return x + 1;\n}\n",
    )
    .unwrap();
    fs::write(
        &caller,
        "import { compute } from './math';\nexport function useIt(): number {\n  return compute(5);\n}\n",
    )
    .unwrap();
    fs::write(
        &test_file,
        "import { useIt } from '../src/caller';\nexport function runTest() { return useIt(); }\n",
    )
    .unwrap();

    init_git(repo);
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-q", "-m", "initial"]);

    run_git(repo, &["config", "user.name", "Bob Reviewer"]);
    run_git(
        repo,
        &["config", "user.email", "222+bob@users.noreply.github.com"],
    );
    fs::write(
        &caller,
        "import { compute } from './math';\nexport function useIt(): number {\n  // keep\n  return compute(5);\n}\n",
    )
    .unwrap();
    run_git(repo, &["add", "src/caller.ts", "test/caller.test.ts"]);
    run_git(repo, &["commit", "-q", "-m", "bob touched caller"]);
    run_git(repo, &["checkout", "-q", "-b", "feat/sig-change"]);

    run_git(repo, &["config", "user.name", "Alice Author"]);
    run_git(
        repo,
        &["config", "user.email", "111+alice@users.noreply.github.com"],
    );
    fs::write(
        &math,
        "export function compute(x: number, y: number): number {\n  return x + y;\n}\n",
    )
    .unwrap();
    run_git(repo, &["add", "src/math.ts"]);
    run_git(
        repo,
        &["commit", "-q", "-m", "alice changed compute signature"],
    );

    let graph = serde_json::json!({
        "meta": { "nodeCount": 6, "edgeCount": 3 },
        "nodes": [
            {"id":"src/math.ts","name":"math.ts","kind":"file","path":"src/math.ts","span":"L1-L3","signature":null,"exported":false,"origin":"ast","body_hash":"1","chars":70},
            {"id":"src/math.ts#compute","name":"compute","kind":"function","path":"src/math.ts","span":"L1-L3","signature":"function compute(x: number, y: number): number","exported":true,"origin":"ast","body_hash":"2"},
            {"id":"src/caller.ts","name":"caller.ts","kind":"file","path":"src/caller.ts","span":"L1-L5","signature":null,"exported":false,"origin":"ast","body_hash":"3","chars":100},
            {"id":"src/caller.ts#useIt","name":"useIt","kind":"function","path":"src/caller.ts","span":"L2-L5","signature":"function useIt(): number","exported":true,"origin":"ast","body_hash":"4"},
            {"id":"test/caller.test.ts","name":"caller.test.ts","kind":"file","path":"test/caller.test.ts","span":"L1-L2","signature":null,"exported":false,"origin":"ast","body_hash":"5","chars":85},
            {"id":"test/caller.test.ts#runTest","name":"runTest","kind":"function","path":"test/caller.test.ts","span":"L2-L2","signature":"function runTest()","exported":true,"origin":"ast","body_hash":"6"}
        ],
        "edges": [
            {"source":"src/caller.ts#useIt","target":"src/math.ts#compute","relation":"calls","confidence":"extracted"},
            {"source":"test/caller.test.ts#runTest","target":"src/caller.ts#useIt","relation":"calls","confidence":"extracted"},
            {"source":"test/caller.test.ts#runTest","target":"src/math.ts#compute","relation":"calls","confidence":"inferred"}
        ],
        "unresolvedCalls": [
            {"name":"compute","source":"src/dyn.ts#dyn","through":"obj","file":null}
        ]
    });
    write_graph(&repo.join("graft"), &graph);
    tmp
}

#[test]
fn brand_switching_and_max_tokens() {
    let tmp = setup_owners_left_behind_repo();
    let repo = tmp.path();

    let graft_ask = Command::new(cargo_bin!("gg-query"))
        .env("TRAIL_INVOKED_AS", "graft")
        .args([
            "ask",
            "compute",
            "--source",
            "--max-tokens",
            "120",
            "--no-semantic",
        ])
        .arg(repo)
        .output()
        .expect("graft ask");
    assert!(graft_ask.status.success());
    let graft_text = String::from_utf8_lossy(&graft_ask.stdout);
    assert!(graft_text.contains("graft ask — \"compute\""));
    assert!(graft_text.contains("budget: about "));

    let bad_tok = Command::new(cargo_bin!("gg-query"))
        .args(["ask", "compute", "--max-tokens", "0"])
        .arg(repo)
        .output()
        .expect("bad max-tokens");
    assert!(!bad_tok.status.success());
    assert!(
        String::from_utf8_lossy(&bad_tok.stderr)
            .contains("--max-tokens must be a whole number of at least 1, got \"0\"")
    );
}

#[test]
fn blast_left_behind_tests_and_owners() {
    let tmp = setup_owners_left_behind_repo();
    let repo = tmp.path();

    let blast_json_out = Command::new(cargo_bin!("gg-query"))
        .args([
            "blast", "--base", "main", "--tests", "--depth", "1", "--format", "json",
        ])
        .arg(repo)
        .output()
        .expect("blast");
    assert!(
        blast_json_out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&blast_json_out.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&blast_json_out.stdout).expect("json");
    assert_eq!(report["basis"], "main...HEAD");
    assert_eq!(report["seeds"][0]["declarationChanged"], true);
    assert_eq!(report["unresolved"][0]["name"], "compute");
    assert_eq!(report["unresolved"][0]["calls"], 1);
    assert_eq!(report["leftBehind"][0]["name"], "useIt");
    assert_eq!(report["leftBehind"][0]["line"], 4);
    assert!(
        report["tests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["path"] == "test/caller.test.ts")
    );
    assert!(
        report["reviewers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["handle"] == "bob")
    );

    let blast_no_owners = Command::new(cargo_bin!("gg-query"))
        .args(["blast", "--base", "main", "--no-owners", "--format", "json"])
        .arg(repo)
        .output()
        .expect("blast --no-owners");
    let no_own_json: serde_json::Value =
        serde_json::from_slice(&blast_no_owners.stdout).expect("json");
    assert!(no_own_json.get("reviewers").is_none());
    assert!(no_own_json["modules"][0].get("owners").is_none());

    let bad_base = Command::new(cargo_bin!("gg-query"))
        .args(["blast", "--base", "nonexistent/branch"])
        .arg(repo)
        .output()
        .expect("bad base");
    assert!(!bad_base.status.success());
    assert!(String::from_utf8_lossy(&bad_base.stderr).contains("fetch-depth: 0"));
}

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("mkdir");
    for entry in fs::read_dir(src).expect("read_dir") {
        let entry = entry.expect("entry");
        let to = dst.join(entry.file_name());
        if entry.file_type().expect("type").is_dir() {
            copy_dir(&entry.path(), &to);
        } else {
            fs::copy(entry.path(), &to).expect("copy");
        }
    }
}

#[test]
fn blast_math_git_diff_matches_updated_ca19897_goldens() {
    let parity_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("parity");
    let tmp = tempdir().expect("tempdir");
    let repo = tmp.path();
    copy_dir(&parity_dir.join("sample-repo"), repo);

    let math_path = repo.join("src/math.ts");
    let mut math_orig = fs::read_to_string(&math_path)
        .unwrap()
        .replace("\r\n", "\n");
    if !math_orig.ends_with('\n') {
        math_orig.push('\n');
    }
    fs::write(&math_path, &math_orig).unwrap();
    init_git(repo);
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-q", "-m", "baseline"]);

    let fp_files = [
        ("src/checkout.ts", repo.join("src/checkout.ts")),
        ("src/math.ts", repo.join("src/math.ts")),
        ("src/order.ts", repo.join("src/order.ts")),
        ("src/report.py", repo.join("src/report.py")),
    ];
    let refs: Vec<(&str, &Path)> = fp_files.iter().map(|(k, v)| (*k, v.as_path())).collect();
    write_fingerprint(&repo.join("graft"), &refs);
    fs::write(
        repo.join(".gitignore"),
        "graft/.cache/fingerprint.*\ngraft/.graph/wiring.sqlite*\n",
    )
    .unwrap();
    run_git(repo, &["add", ".gitignore"]);
    run_git(repo, &["commit", "-q", "-m", "ignore local caches"]);

    let appended = format!("{math_orig}\nexport function zeroTax() {{ return 0; }}\n");
    fs::write(&math_path, appended).unwrap();

    let golden_json = fs::read_to_string(parity_dir.join("golden/blast-math-json.stdout"))
        .unwrap()
        .replace("\r\n", "\n");
    let golden_text = fs::read_to_string(parity_dir.join("golden/blast-math-text.stdout"))
        .unwrap()
        .replace("\r\n", "\n");

    Command::new(cargo_bin!("gg-query"))
        .args(["blast", "--depth", "2", "--format", "json", "--no-owners", "--no-refresh"])
        .arg(repo)
        .assert()
        .success()
        .stdout_eq(golden_json)
        .stderr_eq("index: stale (refresh is off, 1 file changed since the last build); answers may miss those edits\n");

    Command::new(cargo_bin!("gg-query"))
        .args(["blast", "--depth", "2", "--no-owners", "--no-refresh"])
        .arg(repo)
        .assert()
        .success()
        .stdout_eq(golden_text)
        .stderr_eq("index: stale (refresh is off, 1 file changed since the last build); answers may miss those edits\n");
}

#[test]
fn blast_rejects_option_like_base_refs() {
    let tmp = tempdir().expect("tempdir");
    let repo = tmp.path();
    init_git(repo);
    fs::write(repo.join("a.txt"), "one\n").unwrap();
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-q", "-m", "init"]);

    for bad in ["", "-", "--upload-pack=evil", "-n1"] {
        assert!(changed_files(repo, Some(bad)).is_none(), "{bad:?}");
        assert!(diff_authors(repo, bad).is_empty(), "{bad:?}");
    }
}

#[test]
fn blast_handles_l0_span_determinism_and_earliest_evidence_line() {
    let tmp = tempdir().expect("tempdir");
    let repo = tmp.path();
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(
        repo.join("src/a.ts"),
        "export function x() {}\nexport function veryLongSeed() {}\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/use.ts"),
        "export function caller() {\n  x();\n  veryLongSeed();\n}\n",
    )
    .unwrap();
    let graph = serde_json::json!({
        "meta": { "nodeCount": 5, "edgeCount": 1 },
        "nodes": [
            {"id":"src/a.ts","name":"a.ts","kind":"file","path":"src/a.ts","span":"L0-L2","exported":false,"origin":"ast","body_hash":"f0","chars":50},
            {"id":"src/a.ts#x","name":"x","kind":"function","path":"src/a.ts","span":"L0-L1","signature":"function x()","exported":true,"origin":"ast","body_hash":"1"},
            {"id":"src/a.ts#veryLongSeed","name":"veryLongSeed","kind":"function","path":"src/a.ts","span":"L2-L2","signature":"function veryLongSeed()","exported":true,"origin":"ast","body_hash":"2"},
            {"id":"src/use.ts","name":"use.ts","kind":"file","path":"src/use.ts","span":"L1-L4","exported":false,"origin":"ast","body_hash":"u0","chars":60},
            {"id":"src/use.ts#caller","name":"caller","kind":"function","path":"src/use.ts","span":"L1-L4","signature":"function caller()","exported":true,"origin":"ast","body_hash":"u1"}
        ],
        "edges": [
            {"source":"src/use.ts#caller","target":"src/a.ts#x","relation":"calls","confidence":"extracted"}
        ],
        "unresolvedCalls": []
    });
    let ctx = repo.join("graft");
    write_graph(&ctx, &graph);
    let store = GraphStore::open_or_sync(&ctx).unwrap().unwrap();
    let opts = BlastOptions {
        depth: 1,
        tests: false,
        seed_all_on_empty_ranges: true,
    };
    let changed = vec![ChangedFile {
        path: "src/a.ts".to_string(),
        status: ChangeStatus::Modified,
        old_path: None,
        ranges: Vec::new(),
        hunks: Vec::new(),
    }];
    let r1 =
        compute_blast_report(&store, repo, &ctx, changed.clone(), "diff".into(), &opts).unwrap();
    let r2 = compute_blast_report(&store, repo, &ctx, changed, "diff".into(), &opts).unwrap();
    assert_eq!(r1.areas[0].unreached, r2.areas[0].unreached);
    let md = markdown_report(&r1, Some(repo));
    assert!(
        md.contains("```2: x();```"),
        "expected earliest line 2 in:\n{md}"
    );
}

#[test]
fn blast_owners_excludes_noreply_author_by_raw_email() {
    let tmp = tempdir().expect("tempdir");
    let repo = tmp.path();
    init_git(repo);
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/a.ts"), "export const a = 1;\n").unwrap();
    run_git(repo, &["add", "."]);
    run_git(
        repo,
        &["commit", "-q", "-m", "alice", "--date=2026-11-20T00:00:00Z"],
    );
    fs::write(repo.join("src/a.ts"), "export const a = 2;\n").unwrap();
    run_git(repo, &["add", "."]);
    run_git(
        repo,
        &[
            "-c",
            "user.name=Different Display",
            "-c",
            "user.email=222+bob@users.noreply.github.com",
            "commit",
            "-q",
            "-m",
            "bob",
            "--date=2026-11-21T00:00:00Z",
        ],
    );

    let now = 1_795_200_000_000.0; // ~2026-11-21Z
    let kept = owners_for(
        repo,
        &["src/a.ts".to_string()],
        &["222+bob@users.noreply.github.com".to_string()],
        now,
    );
    assert_eq!(kept.len(), 1, "kept={kept:?}");
    assert_eq!(kept[0].name, "Alice Author");
}

#[test]
fn blast_markdown_omits_further_note_at_exact_cap_60() {
    let syms: Vec<Impacted> = (1..=60)
        .map(|i| Impacted {
            id: format!("src/a.ts#fn_{i}"),
            name: format!("fn_{i}"),
            kind: "function".to_string(),
            path: "src/a.ts".to_string(),
            span: format!("L{i}-L{i}"),
            relation: "calls".to_string(),
            depth: 1,
            inferred: false,
        })
        .collect();
    let mut report = BlastReport {
        impacted: syms.clone(),
        modules: vec![ImpactedModule {
            label: "a".to_string(),
            label_source: LabelSource::Symbol,
            key: "a".to_string(),
            files: vec!["src/a.ts".to_string()],
            symbols: syms,
            from: Vec::new(),
            owners: None,
        }],
        ..markdown_fixture()
    };
    let md = markdown_report(&report, None);
    assert!(md.contains("fn_60"), "missing 60th symbol");
    assert!(!md.contains("further symbol"), "unexpected note:\n{md}");

    let overflow = markdown_symbol("src/a.ts", "fn_61", "L61");
    report.impacted.push(overflow.clone());
    report.modules[0].symbols.push(overflow);
    let md = markdown_report(&report, None);
    assert!(md.contains("1 further symbol not listed"), "{md}");
    assert!(!md.contains("fn_61"), "{md}");
}

fn markdown_fixture() -> BlastReport {
    BlastReport {
        basis: "diff".to_string(),
        depth: 1,
        changed: Vec::new(),
        unindexed: Vec::new(),
        deleted: Vec::new(),
        seeds: Vec::new(),
        impacted: Vec::new(),
        modules: Vec::new(),
        test_modules: Vec::new(),
        areas: Vec::new(),
        unresolved: Vec::new(),
        left_behind: Vec::new(),
        tests: None,
        reviewers: None,
    }
}

fn markdown_area(label: &str, tests: TestSignal) -> ChangedArea {
    ChangedArea {
        label: label.into(),
        label_source: LabelSource::Symbol,
        key: label.into(),
        files: Vec::new(),
        seeds: 1,
        tests,
        test_files: Vec::new(),
        changed_test_files: Vec::new(),
        reached: 0,
        behavioural: 0,
        unreached: Vec::new(),
        seed_names: Vec::new(),
        owners: None,
    }
}

fn markdown_symbol(path: &str, name: &str, span: &str) -> Impacted {
    Impacted {
        id: format!("{path}#{name}"),
        name: name.into(),
        kind: "function".into(),
        path: path.into(),
        span: span.into(),
        relation: "calls".into(),
        depth: 1,
        inferred: false,
    }
}

#[test]
fn blast_markdown_prioritises_known_owners_and_caps_rows() {
    let mut report = markdown_fixture();
    report.areas = (0..9)
        .map(|i| markdown_area(&format!("Area {i}"), TestSignal::Na))
        .collect();
    report.reviewers = Some(Vec::new());
    assert!(!markdown_report(&report, None).contains("Who knows this code"));

    let owner = Owner {
        name: "Fixture Alex".into(),
        handle: Some("fixture-alex".into()),
        commits: 2,
        score: 1.0,
        last: 1_789_000_000_000.0,
    };
    let anonymous = Owner {
        name: "Fixture Riley".into(),
        handle: None,
        commits: 1,
        ..owner.clone()
    };
    report.areas[8].owners = Some(vec![owner.clone(), anonymous]);
    report.modules.push(ImpactedModule {
        label: "Dependent".into(),
        label_source: LabelSource::Symbol,
        key: "dependent".into(),
        files: vec!["src/dependent.ts".into()],
        symbols: vec![markdown_symbol("src/dependent.ts", "format", "L1")],
        from: Vec::new(),
        owners: Some(vec![owner]),
    });
    let md = markdown_report(&report, None);
    let owners = md
        .split_once("Who knows this code</strong>")
        .unwrap()
        .1
        .split_once("</details>")
        .unwrap()
        .0;
    let changed = owners.find("| **Area 8** · changed |").unwrap();
    let affected = owners.find("| **Dependent** · affected |").unwrap();
    let unowned = owners.find("| **Area 0** · changed |").unwrap();
    assert!(changed < affected && affected < unowned, "{owners}");
    assert!(owners.contains("2 people across 10 areas"), "{owners}");
    assert!(owners.contains("@fixture-alex — 2 commits"), "{owners}");
    assert!(owners.contains("Fixture Riley — 1 commit"), "{owners}");
    assert!(
        owners.contains("nobody else has touched these files"),
        "{owners}"
    );
    assert!(
        owners.contains("2 further areas") && !owners.contains("**Area 6**"),
        "{owners}"
    );
    assert!(owners.contains("**Area 5**"), "{owners}");
    assert_eq!(
        owners
            .lines()
            .filter(|line| line.starts_with("| **"))
            .count(),
        8
    );
}

#[test]
fn blast_markdown_describes_test_signals_and_truncates_test_lists() {
    let mut report = markdown_fixture();
    let mut changed = markdown_area("Changed", TestSignal::Changed);
    changed.behavioural = 10;
    changed.reached = 1;
    changed.changed_test_files = vec!["test/current.ts".into()];
    changed.unreached = (1..=9).map(|i| format!("operation_{i}")).collect();
    let mut stale = markdown_area("Stale", TestSignal::Stale);
    stale.behavioural = 1;
    stale.reached = 1;
    stale.test_files = vec!["test/stale.ts".into()];
    let mut multiple = stale.clone();
    multiple.label = "Several stale".into();
    multiple.key = "Several stale".into();
    multiple.test_files.push("test/other.ts".into());
    let mut missed = markdown_area("Missing", TestSignal::None);
    missed.behavioural = 1;
    report.areas = vec![
        changed,
        stale,
        multiple,
        missed,
        markdown_area("Metadata", TestSignal::Na),
    ];
    report.tests = Some(
        (1..=21)
            .map(|i| TestReach {
                path: format!("test/reach-{i:02}.ts"),
                depth: 1,
                changed: i == 1,
                inferred: false,
                symbols: vec!["operation".into()],
            })
            .collect(),
    );
    report.test_modules.push(ImpactedModule {
        label: "Test suites".into(),
        label_source: LabelSource::Symbol,
        key: "test suites".into(),
        files: (1..=21)
            .rev()
            .map(|i| format!("test/suite-{i:02}.ts"))
            .collect(),
        symbols: vec![markdown_symbol("test/suite-01.ts", "suite", "L1")],
        from: Vec::new(),
        owners: None,
    });
    let md = markdown_report(&report, None);
    for expected in [
        "1 ✓ · 2 ⚠ · 1 ✗ · 1 –",
        "1 of 10 reached · 1 test file changed here: `test/current.ts`",
        "`operation_8`, …1 more",
        "1 test file reaches it, none changed here",
        "2 test files reach it, none changed here",
        "no test file reaches it",
        "no function, method or class changed here",
        "21 test files, full closure",
        "`test/reach-01.ts` — changed in this diff",
        "`test/reach-20.ts`",
        "…1 more, all in `--format json`",
        "21 test suites also reference this code",
    ] {
        assert!(md.contains(expected), "missing {expected:?}: {md}");
    }
    assert!(!md.contains("`operation_9`"), "{md}");
    assert!(!md.contains("test/reach-21.ts"), "{md}");
    assert!(!md.contains("test/suite-21.ts"), "{md}");
    let first = md.find("`test/suite-01.ts`").unwrap();
    let last = md.find("`test/suite-20.ts`").unwrap();
    assert!(first < last, "{md}");

    report.tests.as_mut().unwrap().clear();
    report.test_modules[0].files.truncate(1);
    let md = markdown_report(&report, None);
    assert!(md.contains("none found, full closure"), "{md}");
    assert!(
        md.contains("1 test suite also references this code"),
        "{md}"
    );
}

#[test]
fn blast_markdown_prefers_symbols_and_falls_back_to_matching_imports() {
    let fixture = tempdir().unwrap();
    let source = fixture.path().join("src");
    fs::create_dir(&source).unwrap();
    fs::write(
        source.join("imported.ts"),
        concat!(
            "import { total } from './old_ledger.ts';\n",
            "import { total } from './ledger.TS';\n",
            "import { total } from './ledger.ts';\n",
        ),
    )
    .unwrap();
    fs::write(
        source.join("called.ts"),
        "import './ledger.ts';\nexport const total = ledgerTotal();\n",
    )
    .unwrap();

    let mut report = markdown_fixture();
    report.changed.push(ChangedFile {
        path: "src/ledger.ts".into(),
        status: ChangeStatus::Modified,
        old_path: None,
        ranges: Vec::new(),
        hunks: Vec::new(),
    });
    report.seeds.push(Seed {
        id: "src/ledger.ts#ledgerTotal".into(),
        name: "ledgerTotal".into(),
        kind: "function".into(),
        path: "src/ledger.ts".into(),
        span: "L1".into(),
        whole_file: false,
        declaration_changed: false,
    });
    report.modules.push(ImpactedModule {
        label: "Totals".into(),
        label_source: LabelSource::Symbol,
        key: "totals".into(),
        files: vec!["src/imported.ts".into(), "src/called.ts".into()],
        symbols: vec![
            markdown_symbol("src/imported.ts", "total", "L1-L3"),
            markdown_symbol("src/called.ts", "total", "L1-L2"),
        ],
        from: Vec::new(),
        owners: None,
    });
    report.impacted = report.modules[0].symbols.clone();
    let md = markdown_report(&report, Some(fixture.path()));
    assert!(
        md.contains("3: import { total } from './ledger.ts';"),
        "{md}"
    );
    assert!(
        md.contains("2: export const total = ledgerTotal();"),
        "{md}"
    );
    assert!(!md.contains("1: import './ledger.ts';"), "{md}");
    assert!(
        !md.contains("old_ledger.ts") && !md.contains("ledger.TS"),
        "{md}"
    );
    let md = markdown_report(&report, None);
    assert!(
        !md.contains("from './ledger.ts'") && !md.contains("= ledgerTotal()"),
        "{md}"
    );
}

#[test]
fn blast_markdown_ignores_unusable_source_evidence() {
    let fixture = tempdir().unwrap();
    let cases = [
        ("unmatched.ts", "L1", "import './ledger\n"),
        ("unrelated.ts", "L1", "import './elsewhere.ts';\n"),
        ("invalid-span.ts", "L0-L1", "import './ledger.ts';\n"),
        ("deployment.yml", "L1", "command: './ledger.ts'\n"),
    ];
    for (path, _, text) in cases {
        fs::write(fixture.path().join(path), text).unwrap();
    }

    let mut report = markdown_fixture();
    report.changed.push(ChangedFile {
        path: "ledger".into(),
        status: ChangeStatus::Modified,
        old_path: None,
        ranges: Vec::new(),
        hunks: Vec::new(),
    });
    report.modules.push(ImpactedModule {
        label: "Potential dependents".into(),
        label_source: LabelSource::Symbol,
        key: "potential dependents".into(),
        files: cases.iter().map(|(path, _, _)| (*path).into()).collect(),
        symbols: cases
            .iter()
            .map(|(path, span, _)| markdown_symbol(path, "fixture", span))
            .collect(),
        from: Vec::new(),
        owners: None,
    });
    report.impacted = report.modules[0].symbols.clone();

    let md = markdown_report(&report, Some(fixture.path()));
    for (path, span, _) in cases {
        assert!(md.contains(&format!("`{path}:{span}`")), "{md}");
    }
    assert!(
        !md.lines().any(|line| {
            line.trim_start()
                .strip_prefix("```")
                .and_then(|quote| quote.as_bytes().first())
                .is_some_and(u8::is_ascii_digit)
        }),
        "{md}"
    );

    fs::copy(
        fixture.path().join("deployment.yml"),
        fixture.path().join("configuration.ts"),
    )
    .unwrap();
    report.modules[0].symbols[2].span = "L1".into();
    report.modules[0].symbols[3].path = "configuration.ts".into();
    report.modules[0].files[3] = "configuration.ts".into();
    report.impacted = report.modules[0].symbols.clone();
    let md = markdown_report(&report, Some(fixture.path()));
    assert!(md.contains("1: import './ledger.ts';"), "{md}");
    assert!(md.contains("1: command: './ledger.ts'"), "{md}");
}
