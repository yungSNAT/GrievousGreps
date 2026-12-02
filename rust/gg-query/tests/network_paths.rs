//! Regression checks for refusing UNC and network paths in `gg-query`.

use std::fs;
use std::path::Path;

use gg_query::crate_source::{CrateSourceArgs, ResolutionStatus, resolve_crate_source};
use gg_query::freshness::probe_query_index;
use tempfile::tempdir;

fn write_git_dep_fixture(repo: &Path, rev_dir: &Path, gitdir_line: &str) {
    fs::create_dir_all(repo).unwrap();
    fs::create_dir_all(rev_dir).unwrap();
    fs::write(
        repo.join("Cargo.lock"),
        "[[package]]\nname = \"dep\"\nversion = \"1.0.0\"\nsource = \"git+https://github.com/example/dep#0123456789abcdef0123456789abcdef01234567\"\n",
    )
    .unwrap();
    fs::write(rev_dir.join(".git"), gitdir_line).unwrap();
}

#[test]
fn crate_source_refuses_explicit_network_lockfile_and_unc_gitdir() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let cargo_home = tmp.path().join("cargo");
    let rev_dir = cargo_home
        .join("git")
        .join("checkouts")
        .join("dep-abc")
        .join("0123456");
    write_git_dep_fixture(&repo, &rev_dir, "gitdir: \\\\0.0.0.0\\share\\dep\\.git\n");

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
}

#[test]
fn crate_source_allows_valid_relative_gitdir_and_explicit_lockfile() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let cargo_home = tmp.path().join("cargo");
    let rev_dir = cargo_home
        .join("git")
        .join("checkouts")
        .join("dep-abc")
        .join("0123456");
    write_git_dep_fixture(&repo, &rev_dir, "gitdir: ../../valid-git\n");
    let valid_git = cargo_home.join("git").join("valid-git");
    fs::create_dir_all(&valid_git).unwrap();
    fs::write(
        valid_git.join("HEAD"),
        "0123456789abcdef0123456789abcdef01234567\n",
    )
    .unwrap();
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

fn plant_dir_link(outside: &Path, link: &Path, unc_target: &str) {
    #[cfg(unix)]
    {
        let _ = outside;
        std::os::unix::fs::symlink(unc_target, link).unwrap();
    }
    #[cfg(windows)]
    {
        let _ = unc_target;
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(outside)
            .status()
            .expect("mklink");
        assert!(st.success());
    }
}

#[test]
fn crate_source_refuses_intermediate_directory_symlinks_on_lockfile_and_git_ref() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let cargo_home = tmp.path().join("cargo");
    let rev_dir = cargo_home
        .join("git")
        .join("checkouts")
        .join("dep-abc")
        .join("0123456");
    let git_dir = cargo_home.join("git").join("db");
    fs::create_dir_all(git_dir.join("refs").join("heads")).unwrap();
    write_git_dep_fixture(&repo, &rev_dir, "gitdir: ../../db\n");
    fs::write(git_dir.join("HEAD"), "ref: refs/heads/symdir/main\n").unwrap();

    let outside = tmp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    plant_dir_link(&outside, &repo.join("symdir"), "\\\\0.0.0.0\\share\\sub");
    plant_dir_link(
        &outside,
        &git_dir.join("refs").join("heads").join("symdir"),
        "\\\\0.0.0.0\\share\\heads",
    );

    let err = resolve_crate_source(&CrateSourceArgs {
        crate_name: "dep",
        repo: &repo,
        version: None,
        cargo_home: Some(&cargo_home),
        lockfile: Some(Path::new("symdir/Cargo.lock")),
    })
    .unwrap_err();
    assert!(err.contains("escapes repository root"), "{err}");

    let report = resolve_crate_source(&CrateSourceArgs {
        crate_name: "dep",
        repo: &repo,
        version: None,
        cargo_home: Some(&cargo_home),
        lockfile: None,
    })
    .unwrap();
    assert_eq!(report.matches[0].status, ResolutionStatus::NotCached);
}

#[test]
fn freshness_probe_skips_unc_path() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let out_dir = repo.join(".graft");
    fs::create_dir_all(out_dir.join(".graph")).unwrap();
    fs::create_dir_all(out_dir.join(".cache")).unwrap();
    fs::write(repo.join("a.ts"), "export const a = 1;\n").unwrap();
    fs::write(out_dir.join(".graph").join("wiring.json"), "{}").unwrap();
    fs::write(
        out_dir.join(".cache").join("fingerprint.1.json"),
        r#"{"version":1,"files":{"a.ts":[1,1.0,"deadbeef"]}}"#,
    )
    .unwrap();

    // Prove the fixture passes wiring.json and fingerprint checks to reach WalkContext::open.
    assert!(probe_query_index(&repo, &out_dir, false).is_some());
    assert!(probe_query_index(Path::new("\\\\0.0.0.0\\share\\repo"), &out_dir, false).is_none());

    #[cfg(unix)]
    {
        let link = tmp.path().join("unc-repo-link");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\repo", &link).unwrap();
        assert!(probe_query_index(&link, &out_dir, false).is_none());
    }
}

#[test]
fn crate_source_skips_symlinked_cargo_home_cache_roots() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let cargo_home = tmp.path().join("cargo");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(cargo_home.join("registry")).unwrap();
    fs::create_dir_all(cargo_home.join("git")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(
        repo.join("Cargo.lock"),
        "[[package]]\nname = \"regdep\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n[[package]]\nname = \"gitdep\"\nversion = \"1.0.0\"\nsource = \"git+https://github.com/example/gitdep#0123456789abcdef0123456789abcdef01234567\"\n",
    )
    .unwrap();
    plant_dir_link(
        &outside,
        &cargo_home.join("registry").join("src"),
        "\\\\0.0.0.0\\share\\reg",
    );
    plant_dir_link(
        &outside,
        &cargo_home.join("git").join("checkouts"),
        "\\\\0.0.0.0\\share\\git",
    );

    for name in ["regdep", "gitdep"] {
        let rep = resolve_crate_source(&CrateSourceArgs {
            crate_name: name,
            repo: &repo,
            version: None,
            cargo_home: Some(&cargo_home),
            lockfile: None,
        })
        .unwrap();
        assert_eq!(rep.matches[0].status, ResolutionStatus::NotCached);
    }
}

#[test]
fn crate_source_rejects_unc_repo_and_missing_cache_dirs() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let empty_cargo = tmp.path().join("empty_cargo");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&empty_cargo).unwrap();
    fs::write(
        repo.join("Cargo.lock"),
        "[[package]]\nname = \"regdep\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n[[package]]\nname = \"gitdep\"\nversion = \"1.0.0\"\nsource = \"git+https://github.com/example/gitdep#0123456789abcdef0123456789abcdef01234567\"\n",
    )
    .unwrap();

    for name in ["regdep", "gitdep"] {
        let rep = resolve_crate_source(&CrateSourceArgs {
            crate_name: name,
            repo: &repo,
            version: None,
            cargo_home: Some(&empty_cargo),
            lockfile: None,
        })
        .unwrap();
        assert_eq!(rep.matches[0].status, ResolutionStatus::NotCached);
    }

    let unc_err = resolve_crate_source(&CrateSourceArgs {
        crate_name: "regdep",
        repo: Path::new("\\\\0.0.0.0\\share\\repo"),
        version: None,
        cargo_home: Some(&empty_cargo),
        lockfile: None,
    })
    .unwrap_err();
    assert!(unc_err.contains("cannot resolve repo"), "{unc_err}");
}

#[test]
fn crate_source_supports_same_share_unc_and_rejects_smb_repo() {
    let tmp = tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let empty_cargo = tmp.path().join("empty_cargo");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&empty_cargo).unwrap();
    fs::write(
        repo.join("Cargo.lock"),
        "[[package]]\nname = \"regdep\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n",
    )
    .unwrap();

    let smb_err = resolve_crate_source(&CrateSourceArgs {
        crate_name: "regdep",
        repo: Path::new("smb://0.0.0.0/share/repo"),
        version: None,
        cargo_home: Some(&empty_cargo),
        lockfile: None,
    })
    .unwrap_err();
    assert!(smb_err.contains("cannot resolve repo"), "{smb_err}");

    #[cfg(windows)]
    if let Some(unc_repo) = via_localhost_share(&repo) {
        let rep = resolve_crate_source(&CrateSourceArgs {
            crate_name: "regdep",
            repo: &unc_repo,
            version: None,
            cargo_home: Some(&empty_cargo),
            lockfile: Some(&unc_repo.join("Cargo.lock")),
        })
        .unwrap();
        assert_eq!(rep.matches[0].status, ResolutionStatus::NotCached);
    }
}

#[cfg(windows)]
fn via_localhost_share(p: &Path) -> Option<std::path::PathBuf> {
    let raw = p.to_string_lossy();
    let bytes = raw.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return None;
    }
    let drive = char::from(bytes[0]).to_ascii_lowercase();
    let cand = std::path::PathBuf::from(format!("\\\\localhost\\{drive}${}", &raw[2..]));
    cand.exists().then_some(cand)
}

#[cfg(unix)]
#[test]
fn crate_source_allows_unmocked_double_slash_share_prefix_on_posix() {
    let tmp = tempfile::Builder::new()
        .prefix("gg-unc-")
        .tempdir_in("/tmp")
        .unwrap();
    let share_name = tmp.path().file_name().unwrap().to_string_lossy();
    let unc_repo = std::path::PathBuf::from(format!("//tmp/{share_name}/repo"));
    let empty_cargo = tmp.path().join("empty_cargo");
    fs::create_dir_all(tmp.path().join("repo")).unwrap();
    fs::create_dir_all(&empty_cargo).unwrap();
    fs::write(
        tmp.path().join("repo").join("Cargo.lock"),
        "[[package]]\nname = \"regdep\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n",
    )
    .unwrap();

    let rep = resolve_crate_source(&CrateSourceArgs {
        crate_name: "regdep",
        repo: &unc_repo,
        version: None,
        cargo_home: Some(&empty_cargo),
        lockfile: Some(&unc_repo.join("Cargo.lock")),
    })
    .unwrap();
    assert_eq!(rep.matches[0].status, ResolutionStatus::NotCached);
}
