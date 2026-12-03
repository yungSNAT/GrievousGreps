use super::{contained_canonical, is_network_path, is_same_share_candidate};
use std::fs;
use std::path::Path;
use tempfile::tempdir;

#[test]
fn network_path_detection_handles_local_verbatim_and_unc_variants() {
    assert!(!is_network_path(Path::new("\\\\?\\C:\\repo\\a.rs")));
    assert!(!is_network_path(Path::new("\\\\?\\C:")));
    assert!(!is_network_path(Path::new("file:///tmp/repo/a.rs")));
    assert!(!is_network_path(Path::new("src/lib.rs")));

    for bad in [
        "\\\\0.0.0.0\\share",
        "//0.0.0.0/share",
        "\\/0.0.0.0/share",
        "/\\0.0.0.0\\share",
        "\\\\?\\UNC\\0.0.0.0\\share",
        "\\\\?\\GlobalRoot\\Device\\Mup\\0.0.0.0\\share",
        "\\\\?\\Volume{0000}\\repo",
        "\\\\.\\pipe\\x",
        "\\\\.",
        "\\??\\UNC\\0.0.0.0\\share",
        "smb://0.0.0.0/share",
        "cifs://0.0.0.0/share",
        "nfs://0.0.0.0/share",
        "file://0.0.0.0/share",
    ] {
        assert!(
            is_network_path(Path::new(bad)),
            "expected network path: {bad}"
        );
    }
}

#[test]
fn contained_canonical_rejects_network_shares_and_escapes() {
    let tmp = tempdir().unwrap();
    let bound = tmp.path();
    fs::write(bound.join("regular"), "not a dir").unwrap();

    assert!(contained_canonical(Path::new("\\\\0.0.0.0\\share\\Cargo.lock"), bound).is_none());
    assert!(
        contained_canonical(
            Path::new("\\\\0.0.0.0\\share\\Cargo.lock"),
            Path::new("\\\\0.0.0.1\\share"),
        )
        .is_none()
    );
    assert!(
        contained_canonical(
            Path::new("\\\\0.0.0.0\\share\\repo\\..\\..\\other\\Cargo.lock"),
            Path::new("\\\\0.0.0.0\\share\\repo"),
        )
        .is_none()
    );
    assert!(
        contained_canonical(
            Path::new("\\\\0.0.0.0\\share\\missing\\Cargo.lock"),
            Path::new("\\\\0.0.0.0\\share\\missing"),
        )
        .is_none()
    );
    assert!(
        contained_canonical(Path::new("Cargo.lock"), Path::new("smb://0.0.0.0/share")).is_none()
    );
    assert!(contained_canonical(Path::new("../outside/Cargo.lock"), bound).is_none());
    assert!(contained_canonical(Path::new("/outside/Cargo.lock"), bound).is_none());
    assert!(
        contained_canonical(
            Path::new("\\\\?\\GlobalRoot\\share\\Cargo.lock"),
            Path::new("\\\\?\\GlobalRoot\\share"),
        )
        .is_none()
    );
    assert!(contained_canonical(Path::new("..\\outside\\Cargo.lock"), bound).is_none());
    assert!(contained_canonical(Path::new("D:\\outside\\Cargo.lock"), bound).is_none());
    assert!(contained_canonical(&bound.join("regular").join("Cargo.lock"), bound).is_none());
    assert!(contained_canonical(Path::new("missing.lock"), bound).is_none());
}

#[test]
fn contained_canonical_and_share_checks_handle_symlinks_and_relative_boundaries() {
    assert!(is_same_share_candidate(
        Path::new("//0.0.0.0/share/repo/Cargo.lock"),
        Path::new("\\\\?\\UNC\\0.0.0.0\\share\\./repo"),
    ));
    assert!(!is_same_share_candidate(
        Path::new("\\\\0.0.0.0\\share\\.."),
        Path::new("\\\\0.0.0.0\\share\\repo"),
    ));
    assert!(!is_same_share_candidate(
        Path::new("\\\\0.0.0.0\\share\\repo"),
        Path::new("C:\\repo"),
    ));
    assert!(!is_same_share_candidate(
        Path::new("\\\\?\\GlobalRoot\\share\\a"),
        Path::new("\\\\?\\GlobalRoot\\share"),
    ));
    assert!(!is_same_share_candidate(
        Path::new("\\\\.\\pipe\\x"),
        Path::new("\\\\.\\pipe"),
    ));

    if Path::new("Cargo.toml").is_file() {
        assert!(contained_canonical(Path::new("Cargo.toml"), Path::new(".")).is_some());
        if let Some(name) = std::env::current_dir()
            .ok()
            .and_then(|d| d.file_name().map(|n| n.to_os_string()))
        {
            let parent_rel = Path::new("..").join(name);
            assert!(contained_canonical(Path::new("Cargo.toml"), &parent_rel).is_some());
        }
    }
    assert!(contained_canonical(Path::new("\\outside\\Cargo.lock"), Path::new("repo")).is_none());

    #[cfg(unix)]
    {
        let tmp = tempdir().unwrap();
        let bound = tmp.path();
        let link = bound.join("unc-link");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\Cargo.lock", &link).unwrap();
        assert!(contained_canonical(&link, bound).is_none());

        let symdir = bound.join("symdir");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\evil", &symdir).unwrap();
        assert!(contained_canonical(&symdir.join("Cargo.lock"), bound).is_none());
    }
}

#[test]
fn unc_parsing_rejects_malformed_shares() {
    assert!(is_same_share_candidate(
        Path::new("\\\\?\\UNC\\HOST\\Share\\Repo\\Sub\\Cargo.lock"),
        Path::new("//host/share/repo/sub"),
    ));
    for bad_unc in [
        "///server/share/x",
        "//server//share/x",
        "\\\\?\\UNC\\\\share\\x",
        "//server/..",
        "//server/.",
        "\\\\?\\UNC\\.\\pipe",
        "//../share/x",
        "\\\\?\\UNC\\?\\share\\x",
    ] {
        assert!(
            !is_same_share_candidate(Path::new(bad_unc), Path::new("//server/share")),
            "expected rejected UNC: {bad_unc}"
        );
        assert!(
            !is_same_share_candidate(Path::new(bad_unc), Path::new(bad_unc)),
            "expected invalid UNC self: {bad_unc}"
        );
    }
}

#[test]
fn contained_canonical_handles_unc_boundaries_and_windows_case() {
    assert!(
        contained_canonical(
            Path::new("../other/Cargo.lock"),
            Path::new("\\\\0.0.0.0\\share\\repo")
        )
        .is_none()
    );
    assert!(
        contained_canonical(
            Path::new("Cargo.lock"),
            Path::new("\\\\0.0.0.0\\share\\repo")
        )
        .is_none()
    );
    let tmp = tempdir().unwrap();
    assert!(contained_canonical(Path::new("smb://0.0.0.0/share/Cargo.lock"), tmp.path()).is_none());
    assert!(contained_canonical(Path::new("/a"), Path::new("/a/b")).is_none());
    assert!(contained_canonical(Path::new("sub/D:escape"), tmp.path()).is_none());
    assert!(contained_canonical(Path::new("sub/../D:escape"), tmp.path()).is_none());
    {
        use super::{normalize_lexical, strip_lexical_base};

        assert!(normalize_lexical(Path::new("sub/D:escape")).is_none());
        assert!(normalize_lexical(Path::new("sub/../D:escape")).is_none());
        let short = normalize_lexical(Path::new("/a")).unwrap();
        let longer = normalize_lexical(Path::new("/a/b")).unwrap();
        assert!(strip_lexical_base(&short, &longer).is_none());
        assert!(
            strip_lexical_base(&(String::from("c:"), vec![]), &(String::from("d:"), vec![]))
                .is_none()
        );
    }
    #[cfg(unix)]
    {
        let sym_bound = tmp.path().join("unc-bound");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\sub", &sym_bound).unwrap();
        assert!(contained_canonical(&sym_bound.join("Cargo.lock"), &sym_bound).is_none());
    }
}

#[cfg(windows)]
#[test]
fn contained_canonical_handles_windows_case_and_unc_share() {
    use super::{normalize_lexical, strip_lexical_base};

    let tmp = tempdir().unwrap();
    let sub = tmp.path().join("CaseSub");
    fs::create_dir_all(&sub).unwrap();
    let lock = sub.join("Cargo.lock");
    fs::write(&lock, "").unwrap();
    let upper_lock = Path::new(&lock.to_string_lossy().to_ascii_uppercase()).to_path_buf();
    assert!(contained_canonical(&upper_lock, tmp.path()).is_some());

    let unc_bound = normalize_lexical(Path::new("//HOST/Share/Repo")).unwrap();
    let unc_cand =
        normalize_lexical(Path::new("\\\\?\\UNC\\host\\SHARE\\repo\\Cargo.lock")).unwrap();
    assert_eq!(
        strip_lexical_base(&unc_cand, &unc_bound),
        Some(vec![std::ffi::OsString::from("Cargo.lock")])
    );
}

#[test]
fn canonicalize_boundary_allows_same_share_and_skips_canon_on_cross_share() {
    use super::canonicalize_boundary_with;
    use std::cell::Cell;
    use std::io;
    use std::path::PathBuf;

    let ok = canonicalize_boundary_with(
        Path::new("//host/share/repo"),
        |p| Ok(p.to_path_buf()),
        |p| Ok(p.to_path_buf()),
    );
    assert_eq!(ok, Some(PathBuf::from("//host/share/repo")));

    let cross_canon = canonicalize_boundary_with(
        Path::new("//host/share/repo"),
        |p| Ok(p.to_path_buf()),
        |_| Ok(PathBuf::from("//evil/share/repo")),
    );
    assert!(cross_canon.is_none());

    let called = Cell::new(false);
    let cross_pre = canonicalize_boundary_with(
        Path::new("//host/share/cross-bound"),
        |_| Err(io::Error::new(io::ErrorKind::InvalidInput, "cross-share")),
        |p| {
            called.set(true);
            Ok(p.to_path_buf())
        },
    );
    assert!(cross_pre.is_none());
    assert!(!called.get());

    #[cfg(unix)]
    {
        let lex = super::normalize_lexical(Path::new("\\foo.md")).unwrap();
        assert_eq!(lex.1, vec![std::ffi::OsString::from("\\foo.md")]);
    }
}

#[test]
fn verify_canon_preserving_share_restores_posix_slash_and_rejects_local_escape() {
    use super::verify_canon_preserving_share;
    use std::path::PathBuf;

    let escaped = verify_canon_preserving_share(
        Path::new("//host/share/repo"),
        PathBuf::from("/other/repo"),
        |_| Ok(PathBuf::from("/host/share")),
    );
    assert!(escaped.is_err());

    #[cfg(not(windows))]
    {
        let restored = verify_canon_preserving_share(
            Path::new("//host/share/repo"),
            PathBuf::from("/host/share/repo"),
            |_| Ok(PathBuf::from("/host/share")),
        )
        .unwrap();
        assert_eq!(restored, PathBuf::from("//host/share/repo"));

        let share_only = verify_canon_preserving_share(
            Path::new("//host/share"),
            PathBuf::from("/host/share"),
            |_| Ok(PathBuf::from("/host/share")),
        )
        .unwrap();
        assert_eq!(share_only, PathBuf::from("//host/share"));

        let root_share = verify_canon_preserving_share(
            Path::new("//host/share/etc/passwd"),
            PathBuf::from("/etc/passwd"),
            |_| Ok(PathBuf::from("/")),
        );
        assert!(root_share.is_err());
    }
}

#[test]
fn discover_lockfiles_handles_aliased_raw_and_canon_boundaries() {
    use super::discover_lockfiles;

    let tmp = tempdir().unwrap();
    let real_parent = tmp.path().join("real");
    let alias_parent = tmp.path().join("alias");
    let repo_real = real_parent.join("repo");
    fs::create_dir_all(&repo_real).unwrap();
    fs::write(repo_real.join("Cargo.lock"), "").unwrap();

    #[cfg(unix)]
    std::os::unix::fs::symlink(&real_parent, &alias_parent).unwrap();
    #[cfg(windows)]
    {
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&alias_parent)
            .arg(&real_parent)
            .status()
            .unwrap();
        assert!(st.success());
    }

    let raw_repo = alias_parent.join("repo");
    let canon_repo = fs::canonicalize(&raw_repo).unwrap();
    fs::create_dir_all(repo_real.join("sub_dir")).unwrap();
    assert!(discover_lockfiles(&raw_repo, &canon_repo, Some(&raw_repo.join("Cargo.lock"))).is_ok());
    assert!(
        discover_lockfiles(&raw_repo, &canon_repo, Some(&canon_repo.join("Cargo.lock"))).is_ok()
    );
    assert!(discover_lockfiles(&raw_repo, &canon_repo, Some(&raw_repo.join("sub_dir"))).is_err());
    assert!(
        discover_lockfiles(
            &raw_repo,
            &canon_repo,
            Some(&real_parent.join("outside.lock"))
        )
        .is_err()
    );
}

#[test]
fn contained_canonical_handles_short_alias_prefixes_on_unc_and_rejects_symlinks() {
    use super::contained_canonical_with;
    use std::path::PathBuf;

    let (bound, short_lock, long_lock, sym_lock, escape_lock, prefix_mismatch) = if cfg!(windows) {
        (
            "\\\\localhost\\c$\\Users\\runneradmin\\repo",
            "\\\\localhost\\c$\\Users\\RUNNER~1\\repo\\Cargo.lock",
            "\\\\?\\UNC\\localhost\\c$\\Users\\runneradmin\\repo\\Cargo.lock",
            "\\\\localhost\\c$\\Users\\sym\\repo\\Cargo.lock",
            "\\\\localhost\\c$\\Users\\RUNNER~1\\other\\Cargo.lock",
            "\\\\localhost\\c$\\short\\Cargo.lock",
        )
    } else {
        (
            "//host/share/Users/runneradmin/repo",
            "//host/share/Users/RUNNER~1/repo/Cargo.lock",
            "//host/share/Users/runneradmin/repo/Cargo.lock",
            "//host/share/Users/sym/repo/Cargo.lock",
            "//host/share/Users/RUNNER~1/other/Cargo.lock",
            "//host/share/Cargo.lock",
        )
    };
    let map = |p: &Path| -> PathBuf {
        let s = p.to_string_lossy().replace("RUNNER~1", "runneradmin");
        if cfg!(windows) && s.starts_with("\\\\") && !s.starts_with("\\\\?\\") {
            PathBuf::from(format!("\\\\?\\UNC\\{}", &s[2..]))
        } else {
            PathBuf::from(s)
        }
    };
    let ok = contained_canonical_with(
        Path::new(short_lock),
        Path::new(bound),
        |p| Ok(p.to_path_buf()),
        |p, _| !p.to_string_lossy().contains("sym"),
        |p| Ok(map(p)),
    );
    assert_eq!(ok, Some(PathBuf::from(long_lock)));
    for bad in [sym_lock, escape_lock, prefix_mismatch] {
        let res = contained_canonical_with(
            Path::new(bad),
            Path::new(bound),
            |p| Ok(p.to_path_buf()),
            |p, _| !p.to_string_lossy().contains("sym"),
            |p| Ok(map(p)),
        );
        assert!(res.is_none(), "expected None for {bad}");
    }
}

#[test]
fn contained_canonical_handles_local_short_alias_prefixes() {
    use super::contained_canonical_with;
    use std::path::PathBuf;

    let (bound, short_lock, long_lock) = if cfg!(windows) {
        (
            "C:\\Users\\runneradmin\\repo",
            "C:\\Users\\RUNNER~1\\repo\\Cargo.lock",
            "C:\\Users\\runneradmin\\repo\\Cargo.lock",
        )
    } else {
        (
            "/Users/runneradmin/repo",
            "/Users/RUNNER~1/repo/Cargo.lock",
            "/Users/runneradmin/repo/Cargo.lock",
        )
    };
    let ok = contained_canonical_with(
        Path::new(short_lock),
        Path::new(bound),
        |p| Ok(p.to_path_buf()),
        |_, _| true,
        |p| {
            Ok(PathBuf::from(
                p.to_string_lossy().replace("RUNNER~1", "runneradmin"),
            ))
        },
    );
    assert_eq!(ok, Some(PathBuf::from(long_lock)));
}
