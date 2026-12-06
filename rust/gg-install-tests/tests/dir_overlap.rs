//! `GG_INSTALL_DIR` and `GG_APP_DIR` must never overlap, under any spelling the
//! filesystem treats as the same folder: equal, nested, through symlinks, by
//! case on case-insensitive Darwin volumes and by Unicode normalisation. Every
//! refused run must leave the disk and the network untouched, which the canary
//! `curl`, `git` and `mkdir` and the absent target folders show.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use gg_install_tests::stderr;

mod common;
use common::*;

#[test]
fn equal_nested_and_symlinked_dirs_rejected() {
    let c = Case::new();
    let real = c.p("ov-real");
    let link = c.p("ov-link");
    fs::create_dir_all(&real).unwrap();
    symlink(&real, &link).unwrap();
    let accepted = c.accepted(&c.p("ov-eq"), &c.p("ov-eq"))
        || c.accepted(&c.p("ov-nest1"), &c.p("ov-nest1/sub/app"))
        || c.accepted(&c.p("ov-nest2/sub/bin"), &c.p("ov-nest2"))
        || c.accepted(&real, &link.join("app"));
    assert!(
        !accepted
            && c.untouched(&[
                c.p("ov-eq"),
                c.p("ov-nest1"),
                c.p("ov-nest2"),
                real.join("app")
            ]),
        "overlapping GG_INSTALL_DIR and GG_APP_DIR was accepted or touched disk/network"
    );
}

/// `s6/a/link` points at `s6/b/sub`, so `a/link/../bundle` is `b/bundle`.
fn s6_root(c: &Case) -> PathBuf {
    let root = c.p("s6");
    fs::create_dir_all(root.join("a")).unwrap();
    fs::create_dir_all(root.join("b/sub")).unwrap();
    symlink(root.join("b/sub"), root.join("a/link")).unwrap();
    root
}

#[test]
fn s6_symlink_parent_resolves_physically() {
    let c = Case::new();
    let root = s6_root(&c);
    let app = root.join("a/link/../bundle");
    let accepted = c.accepted(&root.join("b/bundle"), &app) || c.accepted(&root.join("b"), &app);
    assert!(
        !accepted && c.untouched(&[root.join("b/bundle"), root.join("a/bundle")]),
        "S6 symlink a/link/../bundle overlap was accepted or touched disk/network"
    );
}

#[test]
fn s6_darwin_case_and_nfd_overlaps_rejected() {
    let c = Case::new().darwin(&[("diskutil", DISKUTIL_FAILS)]);
    let root = s6_root(&c);
    let t = |s: &str| c.p(s);
    let accepted = c.accepted(&t("S6Case/Bin"), &t("s6case/bin"))
        || c.accepted(&t("S6CaseNest"), &t("s6casenest/sub/app"))
        || c.accepted(&root.join("b/Bundle"), &root.join("a/link/../bundle"))
        || c.accepted(&t(&format!("{U_NFC}/Bin")), &t(&format!("{U_NFD}/bin")))
        || c.accepted(&t(SZ), &t("STRASSE/sub/app"));
    let left = [
        "S6Case",
        "s6case",
        "S6CaseNest",
        "s6casenest",
        U_NFC,
        U_NFD,
        SZ,
        "STRASSE",
    ]
    .map(t);
    assert!(
        !accepted && c.untouched(&left),
        "S6 Darwin case-insensitive nonexistent path overlap was accepted or touched disk"
    );
}

#[test]
fn s6_s20_darwin_case_insensitive_apfs() {
    let c = Case::new().darwin(&[("diskutil", &diskutil("", "APFS", "APFS"))]);
    let t = |s: String| c.p(&s);
    let pairs = [
        ("Bin", "bin"),
        (
            &format!("{U_NFC}/Bin") as &str,
            &format!("{U_NFD}/bin") as &str,
        ),
        (SZ, "STRASSE/sub/app"),
        (ANG_NFC, ANG_SIGN),
    ]
    .map(|(a, b)| (t(format!("S6CI/{a}")), t(format!("s6ci/{b}"))));
    let same_root = [(NEQ, EQ_SLASH), (CJK_COMPAT, CJK_UNIFIED), (COMP_A, COMP_B)]
        .map(|(a, b)| (t(format!("S6CI/{a}")), t(format!("S6CI/{b}"))));
    let accepted = pairs
        .iter()
        .chain(&same_root)
        .any(|(bin, app)| c.accepted(bin, app));
    assert!(
        !accepted && c.untouched(&[c.p("S6CI"), c.p("s6ci")]),
        "S6 + S20 Darwin case-insensitive APFS test failed"
    );
}

#[test]
fn s20_darwin_journaled_hfs_keeps_tn1150_ranges() {
    let c = Case::new().darwin(&[(
        "diskutil",
        &diskutil("", "Journaled HFS+", "Mac OS Extended (Journaled)"),
    )]);
    let t = |s: &str| c.p(&format!("S20JHFS/{s}"));
    let errors: Vec<String> = [(NEQ, EQ_SLASH), (CJK_COMPAT, CJK_UNIFIED)]
        .iter()
        .filter_map(|(a, b)| c.check(&t(a), &t(b)).err())
        .collect();
    let accepted = c.accepted(&t("Bin"), &c.p("s20jhfs/bin"))
        || c.accepted(&t(NFC_LOW), &t(CAFE_NFD))
        || c.accepted(&t(COMP_A), &t(COMP_B));
    assert!(
        errors.is_empty() && !accepted && c.untouched(&[c.p("S20JHFS"), c.p("s20jhfs")]),
        "S20 Darwin case-insensitive Journaled HFS+ test failed: {}",
        errors.concat()
    );
}

#[test]
fn s16_s20_darwin_case_sensitive_apfs() {
    let c = Case::new().darwin(&[
        ("df", DF_ONE_DEVICE),
        (
            "diskutil",
            &diskutil(
                "/dev/disk99s1",
                "Case-sensitive APFS",
                "APFS (Case-sensitive)",
            ),
        ),
    ]);
    let root = c.p("s16-cs");
    fs::create_dir_all(&root).unwrap();
    let (errors, accepted) = s16_pairs(
        &c,
        &root,
        &[("Bin", "bin"), (NFC_LOW, U_NFD)],
        &[
            (ANG_NFC, ANG_SIGN),
            (NEQ, EQ_SLASH),
            (CJK_COMPAT, CJK_UNIFIED),
            (COMP_A, COMP_B),
            (NFC_SAME, U_NFD),
            ("Bin", "Bin/sub"),
        ],
    );
    assert!(
        errors.is_empty() && !accepted && c.untouched(&s16_names(&root)),
        "S16 Darwin case-sensitive APFS test failed: {}",
        errors.concat()
    );
}

#[test]
fn s16_s20_s24_darwin_case_sensitive_hfs() {
    let c = Case::new().darwin(&[
        ("df", DF_ONE_DEVICE),
        (
            "diskutil",
            &diskutil(
                "/dev/disk99s1",
                "Case-sensitive Journaled HFS+",
                "Mac OS Extended (Case-sensitive, Journaled)",
            ),
        ),
    ]);
    let root = c.p("s16-cs");
    fs::create_dir_all(&root).unwrap();
    let (errors, accepted) = s16_pairs(
        &c,
        &root,
        &[
            ("Bin", "bin"),
            (NFC_LOW, U_NFD),
            (ANG_NFC, ANG_SIGN),
            (NEQ, EQ_SLASH),
            (CJK_COMPAT, CJK_UNIFIED),
        ],
        &[(NFC_SAME, U_NFD), (COMP_A, COMP_B)],
    );
    assert!(
        errors.is_empty() && !accepted && c.untouched(&s16_names(&root)),
        "S16 Darwin case-sensitive HFS+ test failed: {}",
        errors.concat()
    );
}

#[test]
fn s16_mixed_case_sensitive_mount_inside_insensitive_root() {
    let c = Case::new().darwin(&[("df", DF_MIXED), ("diskutil", DISKUTIL_MIXED)]);
    let root = c.p("s16-mix-ci");
    fs::create_dir_all(root.join("CsMount")).unwrap();
    fs::create_dir_all(root.join("Sub")).unwrap();
    let mount = root.join("CsMount");
    let (errors, accepted) = s16_pairs(
        &c,
        &mount,
        &[("Bin", "bin"), (NFC_LOW, U_NFD)],
        &[
            (ANG_NFC, ANG_SIGN),
            (NEQ, EQ_SLASH),
            (CJK_COMPAT, CJK_UNIFIED),
            (NFC_SAME, U_NFD),
        ],
    );
    let parent_accepted = c.accepted(&root.join("Sub"), &root.join("sub"))
        || c.accepted(&root.join("Sub"), &root.join("sub/app"));
    let mut left: Vec<PathBuf> = s16_names(&mount)
        .into_iter()
        .filter(|p| !p.ends_with(COMP_A) && !p.ends_with(COMP_B))
        .collect();
    left.push(root.join("sub/app"));
    assert!(
        errors.is_empty() && !accepted && !parent_accepted && c.untouched(&left),
        "S16_MIXED CI-root check failed: {}",
        errors.concat()
    );
}

#[test]
fn s12_newline_and_cr_paths_rejected() {
    let c = Case::new();
    let app = c.p("s12-app");
    let app_nl = c.p("s12-app\n");
    let bin = c.p("s12-bin");
    let sym_nl = c.p("s12-sym-nl");
    for dir in [&app, &app_nl, &bin] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(app.join("marker"), "S12_CLEAN\n").unwrap();
    fs::write(app_nl.join("marker"), "S12_NL_DIR\n").unwrap();
    fs::write(bin.join("trail"), "S12_CLEAN_BIN\n").unwrap();
    symlink(&app_nl, &sym_nl).unwrap();
    let out = c.p("s12-out");
    let app_run = c.run(&out, &app_nl, false);
    let sym_run = c.run(&out, &sym_nl, false);
    let accepted = app_run.status.success()
        || c.accepted(&c.p("s12-bin\n"), &c.p("s12-other-app"))
        || sym_run.status.success()
        || c.accepted(&out, &c.p("s12-emb\napp"))
        || c.accepted(&out, &c.p("s12-cr\r"));
    let read = |p: PathBuf| fs::read_to_string(p).unwrap();
    assert!(
        !accepted
            && c.untouched(&[out, c.p("s12-other-app")])
            && read(app.join("marker")) == "S12_CLEAN\n"
            && read(app_nl.join("marker")) == "S12_NL_DIR\n"
            && read(bin.join("trail")) == "S12_CLEAN_BIN\n",
        "S12 newline/CR directory test allowed installation or modified sibling directory"
    );
    assert!(
        stderr(&app_run).contains("newline or carriage-return")
            && stderr(&sym_run).contains("newline or carriage-return"),
        "S12 unexpected diagnostics: {}{}",
        stderr(&app_run),
        stderr(&sym_run)
    );
}
