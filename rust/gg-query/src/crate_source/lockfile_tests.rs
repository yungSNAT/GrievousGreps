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
fn contained_canonical_rejects_network_escapes_and_intermediate_symlinks() {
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

    #[cfg(unix)]
    {
        let link = bound.join("unc-link");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\Cargo.lock", &link).unwrap();
        assert!(contained_canonical(&link, bound).is_none());

        let symdir = bound.join("symdir");
        std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\evil", &symdir).unwrap();
        assert!(contained_canonical(&symdir.join("Cargo.lock"), bound).is_none());
    }
}

#[test]
fn unc_parsing_and_relative_containment_handle_case_and_mixed_slashes() {
    let tmp = tempdir().unwrap();
    let bound = tmp.path();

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
    assert!(contained_canonical(Path::new("smb://0.0.0.0/share/Cargo.lock"), bound).is_none());

    #[cfg(windows)]
    {
        use super::{normalize_lexical, strip_lexical_base};

        let sub = bound.join("CaseSub");
        fs::create_dir_all(&sub).unwrap();
        let lock = sub.join("Cargo.lock");
        fs::write(&lock, "").unwrap();
        let upper_lock = Path::new(&lock.to_string_lossy().to_ascii_uppercase()).to_path_buf();
        assert!(contained_canonical(&upper_lock, bound).is_some());

        let unc_bound = normalize_lexical(Path::new("//HOST/Share/Repo")).unwrap();
        let unc_cand =
            normalize_lexical(Path::new("\\\\?\\UNC\\host\\SHARE\\repo\\Cargo.lock")).unwrap();
        assert_eq!(
            strip_lexical_base(&unc_cand, &unc_bound),
            Some(vec![std::ffi::OsString::from("Cargo.lock")])
        );
    }
}
