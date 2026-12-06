//! Overlap checks on real Darwin volumes made with hdiutil, which run only on
//! macOS; elsewhere each test returns at once.
#![cfg(unix)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use gg_install_tests::{Sandbox, stderr, which};

mod common;
use common::*;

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
