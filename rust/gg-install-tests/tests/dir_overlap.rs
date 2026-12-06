//! `GG_INSTALL_DIR` and `GG_APP_DIR` must never overlap, under any spelling the
//! filesystem treats as the same folder: equal, nested, through symlinks, by
//! case on case-insensitive Darwin volumes and by Unicode normalisation. Every
//! refused run must leave the disk and the network untouched, which the canary
//! `curl`, `git` and `mkdir` and the absent target folders show.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use gg_install_tests::{Canary, Sandbox, install, stderr, which};

const U_NFC: &str = "Caf\u{c9}";
const U_NFD: &str = "cafe\u{301}";
const SZ: &str = "Stra\u{df}e";
const ANG_NFC: &str = "\u{c5}";
const ANG_SIGN: &str = "\u{212b}";
const NEQ: &str = "\u{2260}";
const EQ_SLASH: &str = "=\u{338}";
const CJK_COMPAT: &str = "\u{f900}";
const CJK_UNIFIED: &str = "\u{8c48}";
const NFC_LOW: &str = "Caf\u{e9}";
const NFC_SAME: &str = "caf\u{e9}";
const CAFE_NFD: &str = "Cafe\u{301}";
const COMP_A: &str = "a\u{20d0}\u{323}";
const COMP_B: &str = "a\u{323}\u{20d0}";

const DISKUTIL_FAILS: &str = "#!/bin/sh\nexit 1\n";

/// A `df -P` that reports every folder except `/` on `/dev/disk99s1`.
const DF_ONE_DEVICE: &str = r#"#!/bin/sh
if [ "${1:-}" = "-P" ]; then
	shift
	if [ "${1:-}" = "--" ]; then
		shift
	fi
	if [ -d "${1:-}" ] && [ "${1:-}" != "/" ]; then
		printf 'Filesystem 512-blocks Used Available Capacity Mounted on\n'
		printf '/dev/disk99s1 1000000 500000 500000 50%% /\n'
		exit 0
	fi
fi
exit 1
"#;

/// `diskutil info` answering `personality` and `name` for `device`, or for any
/// device when `device` is empty.
fn diskutil(device: &str, personality: &str, name: &str) -> String {
    let test = if device.is_empty() {
        r#"[ "${1:-}" = "info" ]"#.to_owned()
    } else {
        format!(r#"[ "${{1:-}}" = "info" ] && [ "${{2:-}}" = "{device}" ]"#)
    };
    format!(
        "#!/bin/sh\nif {test}; then\n\tprintf '   File System Personality:  {personality}\\n'\n\tprintf '   Name (User Visible):      {name}\\n'\n\texit 0\nfi\nexit 1\n"
    )
}

/// One workspace with the canary on `PATH`, optionally behind a Darwin shim folder.
struct Case {
    sb: Sandbox,
    canary: Canary,
    shim: Option<PathBuf>,
}

impl Case {
    fn new() -> Self {
        let sb = Sandbox::create();
        let canary = sb.canary();
        Self {
            sb,
            canary,
            shim: None,
        }
    }

    /// Adds a shim folder whose `uname -s` answers Darwin, with these extra tools.
    fn darwin(mut self, tools: &[(&str, &str)]) -> Self {
        let shim = self.sb.path("darwin-shim");
        let uname = which("uname").expect("uname on PATH");
        self.sb.script(
            shim.join("uname"),
            &format!(
                "#!/bin/sh\nif [ \"${{1:-}}\" = \"-s\" ]; then\n\techo \"Darwin\"\n\texit 0\nfi\nexec \"{}\" \"$@\"\n",
                uname.display()
            ),
        );
        for (name, body) in tools {
            self.sb.script(shim.join(name), body);
        }
        self.shim = Some(shim);
        self
    }

    fn p(&self, rel: &str) -> PathBuf {
        self.sb.path(rel)
    }

    fn run(&self, bin: &Path, app: &Path, check: bool) -> Output {
        let mut run = install();
        if let Some(shim) = &self.shim {
            run = run.path_prefix(shim);
        }
        run = run
            .path_prefix(&self.canary.dir)
            .env("GG_INSTALL_DIR", bin)
            .env("GG_APP_DIR", app);
        if check {
            run = run.arg("--check");
        }
        run.run()
    }

    /// Whether a full install with these folders was accepted.
    fn accepted(&self, bin: &Path, app: &Path) -> bool {
        self.run(bin, app, false).status.success()
    }

    /// `--check` with these folders; its stderr on failure.
    fn check(&self, bin: &Path, app: &Path) -> Result<(), String> {
        let out = self.run(bin, app, true);
        if out.status.success() {
            Ok(())
        } else {
            Err(stderr(&out))
        }
    }

    fn untouched(&self, paths: &[PathBuf]) -> bool {
        !self.canary.hit.exists() && paths.iter().all(|p| !p.exists())
    }
}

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

/// The S16 names under one root, none of which a refused or checked run may create.
fn s16_names(root: &Path) -> Vec<PathBuf> {
    [
        "Bin",
        "bin",
        NFC_LOW,
        NFC_SAME,
        U_NFD,
        ANG_NFC,
        ANG_SIGN,
        NEQ,
        EQ_SLASH,
        CJK_COMPAT,
        CJK_UNIFIED,
        COMP_A,
        COMP_B,
    ]
    .iter()
    .map(|n| root.join(n))
    .collect()
}

/// Runs `--check` on `ok` pairs and full installs on `refused` pairs under `root`.
fn s16_pairs(
    c: &Case,
    root: &Path,
    ok: &[(&str, &str)],
    refused: &[(&str, &str)],
) -> (Vec<String>, bool) {
    let errors = ok
        .iter()
        .filter_map(|(a, b)| c.check(&root.join(a), &root.join(b)).err())
        .collect();
    let accepted = refused
        .iter()
        .any(|(a, b)| c.accepted(&root.join(a), &root.join(b)));
    (errors, accepted)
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

/// `df -P` for the mixed-sensitivity layout: `s16-mix-cs` and `s16-mix-ci/CsMount`
/// are on the case-sensitive `/dev/disk88s1`; `s16-mix-cs/MountCI` and the rest
/// are on the case-insensitive `/dev/disk88s2`.
const DF_MIXED: &str = r#"#!/bin/sh
if [ "${1:-}" = "-P" ]; then
	shift
	if [ "${1:-}" = "--" ]; then
		shift
	fi
	if [ -d "${1:-}" ] && [ "${1:-}" != "/" ]; then
		printf 'Filesystem 512-blocks Used Available Capacity Mounted on\n'
		case "$1" in
		*/s16-mix-cs/MountCI | */s16-mix-cs/MountCI/*)
			printf '/dev/disk88s2 1000000 500000 500000 50%% /\n'
			;;
		*/s16-mix-cs | */s16-mix-cs/*)
			printf '/dev/disk88s1 1000000 500000 500000 50%% /\n'
			;;
		*/s16-mix-ci/CsMount | */s16-mix-ci/CsMount/*)
			printf '/dev/disk88s1 1000000 500000 500000 50%% /\n'
			;;
		*)
			printf '/dev/disk88s2 1000000 500000 500000 50%% /\n'
			;;
		esac
		exit 0
	fi
fi
exit 1
"#;

const DISKUTIL_MIXED: &str = r#"#!/bin/sh
if [ "${1:-}" = "info" ]; then
	case "${2:-}" in
	/dev/disk88s1)
		printf '   File System Personality:  Case-sensitive APFS\n'
		printf '   Name (User Visible):      APFS (Case-sensitive)\n'
		exit 0
		;;
	/dev/disk88s2)
		printf '   File System Personality:  APFS\n'
		printf '   Name (User Visible):      APFS\n'
		exit 0
		;;
	esac
fi
exit 1
"#;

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
fn s16_mixed_insensitive_mount_inside_case_sensitive_root() {
    let c = Case::new().darwin(&[("df", DF_MIXED), ("diskutil", DISKUTIL_MIXED)]);
    // On macOS the case-sensitive root is a real case-sensitive volume.
    let volume = darwin_tools().then(|| Volume::mount(&c.sb, "s16mix", "Case-sensitive APFS"));
    let root = match &volume {
        Some(v) => v.path.join("s16-mix-cs"),
        None => c.p("s16-mix-cs"),
    };
    fs::create_dir_all(root.join("CaseProbe")).unwrap();
    if root.join("caseprobe").is_dir() {
        return;
    }
    fs::create_dir_all(root.join("MountCI")).unwrap();
    let mut errors = Vec::new();
    errors.extend(
        c.check(&root.join("MountCI/Foo"), &root.join("mountci/Foo"))
            .err(),
    );
    let accepted = c.accepted(&root.join("MountCI/Foo"), &root.join("MountCI/foo"));
    fs::create_dir_all(root.join("mountci")).unwrap();
    errors.extend(
        c.check(&root.join("MountCI/Foo"), &root.join("mountci/Foo"))
            .err(),
    );
    errors.extend(c.check(&root.join("MountCI"), &root.join("mountci")).err());
    assert!(
        errors.is_empty()
            && !accepted
            && c.untouched(&[
                root.join("MountCI/Foo"),
                root.join("MountCI/foo"),
                root.join("mountci/Foo")
            ]),
        "S16_MIXED CS-root check failed: {}",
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

// Real Darwin volumes, created with hdiutil. These run only on macOS.

fn darwin_tools() -> bool {
    cfg!(target_os = "macos") && which("hdiutil").is_some()
}

/// A disk image attached at `path`, detached when dropped.
struct Volume {
    path: PathBuf,
}

impl Volume {
    fn mount(sb: &Sandbox, tag: &str, fs_name: &str) -> Self {
        let mnt = sb.path(format!("darwin-mnt-{tag}"));
        fs::create_dir_all(&mnt).unwrap();
        let mnt = fs::canonicalize(&mnt).unwrap();
        Self::try_mount(sb, tag, fs_name, "32m", &mnt)
            .unwrap_or_else(|log| panic!("real Darwin hdiutil ({fs_name}) failed: {log}"))
    }

    /// Creates `darwin-<tag>.dmg` and attaches it at `mnt`; hdiutil's output on failure.
    fn try_mount(
        sb: &Sandbox,
        tag: &str,
        fs_name: &str,
        size: &str,
        mnt: &Path,
    ) -> Result<Self, String> {
        let img = sb.path(format!("darwin-{tag}.dmg"));
        let volname = format!("gg-{tag}");
        let (img, mnt_str) = (path_str(&img), path_str(mnt));
        for args in [
            &[
                "create", "-size", size, "-fs", fs_name, "-volname", &volname, img,
            ][..],
            &[
                "attach",
                "-nobrowse",
                "-noverify",
                "-mountpoint",
                mnt_str,
                img,
            ][..],
        ] {
            let out = hdiutil(args);
            if !out.status.success() {
                return Err(format!(
                    "{}{}",
                    String::from_utf8_lossy(&out.stdout),
                    stderr(&out)
                ));
            }
        }
        Ok(Self {
            path: mnt.to_path_buf(),
        })
    }
}

impl Drop for Volume {
    fn drop(&mut self) {
        let _ = hdiutil(&["detach", "-force", path_str(&self.path)]);
    }
}

fn hdiutil(args: &[&str]) -> Output {
    Command::new("hdiutil")
        .args(args)
        .output()
        .expect("start hdiutil")
}

fn path_str(path: &Path) -> &str {
    path.to_str().expect("UTF-8 path")
}

/// Whether the temporary folder's volume ignores case.
fn host_case_insensitive(c: &Case) -> bool {
    fs::create_dir_all(c.p("DarwinHostProbe")).unwrap();
    c.p("darwinhostprobe").is_dir()
}

#[test]
fn darwin_real_host_case_insensitive_volume() {
    let c = Case::new();
    if !darwin_tools() || !host_case_insensitive(&c) {
        return;
    }
    let t = |s: String| c.p(&s);
    let accepted = c.accepted(&c.p("DarwinHostCase/Bin"), &c.p("darwinhostcase/bin"))
        || c.accepted(
            &t(format!("DarwinHostCase/{U_NFC}/Bin")),
            &t(format!("darwinhostcase/{U_NFD}/bin")),
        )
        || c.accepted(&c.p("DarwinHostProbe/Bin"), &c.p("darwinhostprobe/bin"));
    assert!(
        !accepted
            && c.untouched(&[
                c.p("DarwinHostCase"),
                c.p("darwinhostcase"),
                c.p("DarwinHostProbe/Bin"),
                c.p("darwinhostprobe/bin"),
            ]),
        "real Darwin host case-insensitive volume check failed"
    );
}

/// The three checks the shell harness ran on each real case-sensitive volume.
fn real_volume(tag: &str, fs_name: &str) {
    let c = Case::new();
    if !darwin_tools() {
        return;
    }
    let v = Volume::mount(&c.sb, tag, fs_name);
    let sub = v.path.join("sub");
    let probe = v.path.join("fs-probe");
    fs::create_dir_all(&sub).unwrap();
    fs::create_dir_all(&probe).unwrap();
    fs::create_dir_all(c.p("DarwinHostExisting")).unwrap();

    let (mut errors, accepted) = s16_pairs(
        &c,
        &sub,
        &[("Bin", "bin"), (NFC_LOW, U_NFD)],
        &[(NFC_SAME, U_NFD), ("Bin", "Bin/nest")],
    );
    errors.extend(c.check(&c.p("DarwinHostMix/Bin"), &sub.join("bin")).err());
    errors.extend(c.check(&c.p("DarwinHostExisting"), &sub.join("Bin")).err());
    assert!(
        errors.is_empty()
            && !accepted
            && c.untouched(&[
                sub.join("Bin"),
                sub.join("bin"),
                sub.join(NFC_LOW),
                sub.join(NFC_SAME),
                sub.join(U_NFD),
                c.p("DarwinHostMix")
            ]),
        "real Darwin {fs_name} volume check failed: {}",
        errors.concat()
    );
    real_volume_unicode(&c, &v, tag, fs_name);
    if host_case_insensitive(&c) {
        real_volume_host_mix(&c, &v, tag, fs_name);
    }
}

/// Whether the kernel folds the TN1150 pairs on this volume, and whether
/// install.sh agrees.
fn real_volume_unicode(c: &Case, v: &Volume, tag: &str, fs_name: &str) {
    let sub = v.path.join("sub");
    let probe = v.path.join("fs-probe");
    for name in [ANG_NFC, NEQ, CJK_COMPAT, COMP_A] {
        fs::create_dir(probe.join(name)).unwrap();
    }
    let pairs = [
        (ANG_NFC, ANG_SIGN),
        (NEQ, EQ_SLASH),
        (CJK_COMPAT, CJK_UNIFIED),
    ];
    let left: Vec<PathBuf> = [
        ANG_NFC,
        ANG_SIGN,
        NEQ,
        EQ_SLASH,
        CJK_COMPAT,
        CJK_UNIFIED,
        COMP_A,
        COMP_B,
    ]
    .iter()
    .map(|n| sub.join(n))
    .collect();
    if tag == "apfs" {
        let kernel_collides =
            pairs.iter().all(|(_, b)| probe.join(b).is_dir()) && probe.join(COMP_B).is_dir();
        let accepted = pairs
            .iter()
            .chain(&[(COMP_A, COMP_B)])
            .any(|(a, b)| c.accepted(&sub.join(a), &sub.join(b)));
        assert!(
            kernel_collides && !accepted && c.untouched(&left),
            "real Darwin {fs_name} NFD parity check failed"
        );
    } else {
        let kernel_keeps =
            pairs.iter().all(|(_, b)| !probe.join(b).is_dir()) && probe.join(COMP_B).is_dir();
        for (_, b) in pairs {
            fs::create_dir(probe.join(b)).unwrap();
        }
        let (errors, accepted) = s16_pairs(c, &sub, &pairs, &[(COMP_A, COMP_B)]);
        assert!(
            kernel_keeps && errors.is_empty() && !accepted && c.untouched(&left),
            "real Darwin {fs_name} TN1150 parity check failed: {}",
            errors.concat()
        );
    }
}

/// On a case-insensitive host, the mount point's own case does not change the
/// case-sensitive rules inside it.
fn real_volume_host_mix(c: &Case, v: &Volume, tag: &str, fs_name: &str) {
    let sub = v.path.join("sub");
    let parent = v.path.parent().unwrap();
    let upper = parent.join(format!("DARWIN-MNT-{tag}/sub/Bin"));
    let err = c.check(&upper, &sub.join("bin")).err();
    let accepted = c.accepted(&upper, &sub.join("Bin"));
    assert!(
        err.is_none() && !accepted && c.untouched(&[sub.join("Bin"), sub.join("bin")]),
        "real Darwin CI host + {fs_name} mount mixed check failed: {}",
        err.unwrap_or_default()
    );
}

#[test]
fn darwin_real_case_sensitive_apfs_volume() {
    real_volume("apfs", "Case-sensitive APFS");
}

#[test]
fn darwin_real_case_sensitive_hfs_volume() {
    real_volume("hfsx", "Case-sensitive HFS+");
}

#[test]
fn darwin_real_nested_insensitive_mount_in_case_sensitive_volume() {
    let c = Case::new();
    if !darwin_tools() {
        return;
    }
    let outer = Volume::mount(&c.sb, "apfs", "Case-sensitive APFS");
    let inner_mnt = outer.path.join("MountCI");
    fs::create_dir_all(&inner_mnt).unwrap();
    let mut log = String::new();
    let specs = [("JHFS+", "8m", "jhfs"), ("APFS", "32m", "apfs")];
    let inner = specs.into_iter().find_map(|(fs_name, size, tag)| {
        let tag = format!("ci-sub-{tag}");
        match Volume::try_mount(&c.sb, &tag, fs_name, size, &inner_mnt) {
            Ok(v) => Some((fs_name, v)),
            Err(e) => {
                log.push_str(&e);
                let _ = hdiutil(&["detach", "-force", path_str(&inner_mnt)]);
                None
            }
        }
    });
    let Some((fs_name, _inner)) = inner else {
        let _ = fs::remove_dir(&inner_mnt);
        println!(
            "  SKIP: real Darwin nested DMG-in-DMG CI-in-CS attach unavailable on host: {log}"
        );
        return;
    };
    let err = c
        .check(&inner_mnt.join("Foo"), &outer.path.join("mountci/Foo"))
        .err();
    let accepted = c.accepted(&inner_mnt.join("Foo"), &inner_mnt.join("foo"));
    assert!(
        err.is_none()
            && !accepted
            && c.untouched(&[
                inner_mnt.join("Foo"),
                inner_mnt.join("foo"),
                outer.path.join("mountci")
            ]),
        "real Darwin nested {fs_name} CI-in-CS mount test failed: {}",
        err.unwrap_or_default()
    );
}
