//! The workspace, shims and Unicode names the directory overlap tests share.
#![allow(dead_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Output;

use gg_install_tests::{Canary, Sandbox, install, stderr, which};

pub const U_NFC: &str = "Caf\u{c9}";
pub const U_NFD: &str = "cafe\u{301}";
pub const SZ: &str = "Stra\u{df}e";
pub const ANG_NFC: &str = "\u{c5}";
pub const ANG_SIGN: &str = "\u{212b}";
pub const NEQ: &str = "\u{2260}";
pub const EQ_SLASH: &str = "=\u{338}";
pub const CJK_COMPAT: &str = "\u{f900}";
pub const CJK_UNIFIED: &str = "\u{8c48}";
pub const NFC_LOW: &str = "Caf\u{e9}";
pub const NFC_SAME: &str = "caf\u{e9}";
pub const CAFE_NFD: &str = "Cafe\u{301}";
pub const COMP_A: &str = "a\u{20d0}\u{323}";
pub const COMP_B: &str = "a\u{323}\u{20d0}";

pub const DISKUTIL_FAILS: &str = "#!/bin/sh\nexit 1\n";

/// A `df -P` that reports every folder except `/` on `/dev/disk99s1`.
pub const DF_ONE_DEVICE: &str = r#"#!/bin/sh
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
pub fn diskutil(device: &str, personality: &str, name: &str) -> String {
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
pub struct Case {
    pub sb: Sandbox,
    pub canary: Canary,
    pub shim: Option<PathBuf>,
}

impl Case {
    pub fn new() -> Self {
        let sb = Sandbox::create();
        let canary = sb.canary();
        Self {
            sb,
            canary,
            shim: None,
        }
    }

    /// Adds a shim folder whose `uname -s` answers Darwin, with these extra tools.
    pub fn darwin(mut self, tools: &[(&str, &str)]) -> Self {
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

    pub fn p(&self, rel: &str) -> PathBuf {
        self.sb.path(rel)
    }

    pub fn run(&self, bin: &Path, app: &Path, check: bool) -> Output {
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
    pub fn accepted(&self, bin: &Path, app: &Path) -> bool {
        self.run(bin, app, false).status.success()
    }

    /// `--check` with these folders; its stderr on failure.
    pub fn check(&self, bin: &Path, app: &Path) -> Result<(), String> {
        let out = self.run(bin, app, true);
        if out.status.success() {
            Ok(())
        } else {
            Err(stderr(&out))
        }
    }

    pub fn untouched(&self, paths: &[PathBuf]) -> bool {
        !self.canary.hit.exists() && paths.iter().all(|p| !p.exists())
    }
}

/// The S16 names under one root, none of which a refused or checked run may create.
pub fn s16_names(root: &Path) -> Vec<PathBuf> {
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
pub fn s16_pairs(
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

/// `df -P` for the mixed-sensitivity layout: `s16-mix-cs` and `s16-mix-ci/CsMount`
/// are on the case-sensitive `/dev/disk88s1`; `s16-mix-cs/MountCI` and the rest
/// are on the case-insensitive `/dev/disk88s2`.
pub const DF_MIXED: &str = r#"#!/bin/sh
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

pub const DISKUTIL_MIXED: &str = r#"#!/bin/sh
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

/// Whether the temporary folder's volume ignores case.
pub fn host_case_insensitive(c: &Case) -> bool {
    fs::create_dir_all(c.p("DarwinHostProbe")).unwrap();
    c.p("darwinhostprobe").is_dir()
}
