//! Regression checks for refusing UNC and network paths in `gg-query`.

use std::fs;
use std::path::Path;

use gg_query::crate_source::{CrateSourceArgs, ResolutionStatus, resolve_crate_source};
use gg_query::freshness::probe_query_index;
use tempfile::tempdir;

#[test]
fn crate_source_refuses_explicit_network_lockfile_and_unc_gitdir() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    fs::write(
        repo.join("Cargo.lock"),
        "[[package]]\nname = \"dep\"\nversion = \"1.0.0\"\nsource = \"git+https://github.com/example/dep#0123456789abcdef0123456789abcdef01234567\"\n",
    )
    .unwrap();

    let cargo_home = tmp.path().join("cargo");
    let rev_dir = cargo_home
        .join("git")
        .join("checkouts")
        .join("dep-abc")
        .join("0123456");
    fs::create_dir_all(&rev_dir).unwrap();
    fs::write(
        rev_dir.join(".git"),
        "gitdir: \\\\0.0.0.0\\share\\dep\\.git\n",
    )
    .unwrap();

    for net_lf in [
        "\\\\0.0.0.0\\share\\Cargo.lock",
        "//0.0.0.0/share/Cargo.lock",
        "smb://0.0.0.0/share/Cargo.lock",
    ] {
        let err = resolve_crate_source(&CrateSourceArgs {
            crate_name: "dep",
            repo: &repo,
            version: None,
            cargo_home: Some(&cargo_home),
            lockfile: Some(Path::new(net_lf)),
        })
        .unwrap_err();
        assert!(
            err.contains("escapes repository root"),
            "unexpected error for {net_lf}: {err}"
        );
    }

    let report = resolve_crate_source(&CrateSourceArgs {
        crate_name: "dep",
        repo: &repo,
        version: None,
        cargo_home: Some(&cargo_home),
        lockfile: None,
    })
    .unwrap();
    assert_eq!(report.matches[0].status, ResolutionStatus::NotCached);

    let valid_git = cargo_home.join("git").join("valid-git");
    fs::create_dir_all(&valid_git).unwrap();
    fs::write(
        valid_git.join("HEAD"),
        "0123456789abcdef0123456789abcdef01234567\n",
    )
    .unwrap();
    fs::write(rev_dir.join(".git"), "gitdir: ../../valid-git\n").unwrap();
    let explicit_ok = resolve_crate_source(&CrateSourceArgs {
        crate_name: "dep",
        repo: &repo,
        version: None,
        cargo_home: Some(&cargo_home),
        lockfile: Some(Path::new("Cargo.lock")),
    })
    .unwrap();
    assert_eq!(explicit_ok.matches[0].status, ResolutionStatus::NotCached);
}

#[test]
fn freshness_probe_skips_unc_path() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    assert!(
        probe_query_index(
            Path::new("\\\\0.0.0.0\\share\\repo"),
            &repo.join(".graft"),
            false
        )
        .is_none()
    );
}
