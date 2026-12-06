//! Harness for the offline tests of `install.sh`. Each test gets its own
//! temporary workspace, writes executable shims into it and starts the
//! installer with `sh`, as a user would.

use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// The repository root, two levels above this crate.
#[must_use]
pub fn repo_root() -> PathBuf {
    fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .expect("resolve the repository root")
}

/// Finds `name` on this process's `PATH`, as `command -v` would.
#[must_use]
pub fn which(name: &str) -> Option<PathBuf> {
    let paths = env::var_os("PATH")?;
    env::split_paths(&paths)
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
}

/// A proxy address nothing listens on (the discard port). `curl`, `git` and
/// `npm` all honour these variables, so a run that gets past the installer's
/// guards fails to connect instead of reaching the network.
pub const CLOSED_PROXY: &str = "http://127.0.0.1:9";

/// The only variables an installer run inherits; locale keeps text handling
/// as the developer's shell has it. Everything else, `GG_*` and
/// `XDG_DATA_HOME` included, is cleared.
const INHERITED: [&str; 4] = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"];

/// A temporary workspace, removed when dropped. Installer runs started from it
/// get its `home` and `tmp` folders as `HOME` and `TMPDIR`.
pub struct Sandbox {
    dir: tempfile::TempDir,
}

/// Stand-ins for `curl`, `git` and `mkdir` that create `hit` and fail, so a
/// run that reaches the network or the disk leaves a trace.
pub struct Canary {
    pub dir: PathBuf,
    pub hit: PathBuf,
}

impl Sandbox {
    #[must_use]
    pub fn create() -> Self {
        let sb = Self {
            dir: tempfile::tempdir().expect("create a temporary workspace"),
        };
        for dir in ["home", "tmp"] {
            fs::create_dir(sb.path(dir)).expect("create the sandbox folder");
        }
        sb
    }

    /// `HOME` for installer runs; it starts empty.
    #[must_use]
    pub fn home(&self) -> PathBuf {
        self.path("home")
    }

    /// Whether the sandbox `HOME` is still empty.
    #[must_use]
    pub fn home_untouched(&self) -> bool {
        fs::read_dir(self.home())
            .expect("read the sandbox home")
            .next()
            .is_none()
    }

    /// One run of `install.sh` under the `sh` found on `PATH` before the run,
    /// with only `INHERITED` passed through, `HOME` and `TMPDIR` inside this
    /// workspace and every proxy variable set to `CLOSED_PROXY`.
    #[must_use]
    pub fn install(&self) -> Install {
        let mut cmd = Command::new(which("sh").expect("sh is on PATH"));
        cmd.arg(repo_root().join("install.sh"))
            .env_clear()
            .envs(INHERITED.iter().filter_map(|k| Some((k, env::var_os(k)?))))
            .env("HOME", self.home())
            .env("TMPDIR", self.path("tmp"));
        for key in [
            "http_proxy",
            "https_proxy",
            "HTTPS_PROXY",
            "all_proxy",
            "ALL_PROXY",
        ] {
            cmd.env(key, CLOSED_PROXY);
        }
        Install {
            cmd,
            path_prefix: Vec::new(),
        }
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    /// `rel` inside the workspace; an absolute `rel` is returned as it is.
    #[must_use]
    pub fn path(&self, rel: impl AsRef<Path>) -> PathBuf {
        self.root().join(rel)
    }

    /// Writes an executable script at `rel`, creating its folder.
    pub fn script(&self, rel: impl AsRef<Path>, body: &str) -> PathBuf {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().expect("a script path has a parent"))
            .expect("create the script folder");
        fs::write(&path, body).expect("write the script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
                .expect("make the script executable");
        }
        path
    }

    #[must_use]
    pub fn canary(&self) -> Canary {
        let dir = self.path("ov-canary");
        let hit = self.path("ov-canary.hit");
        let body = format!("#!/bin/sh\n: >\"{}\"\nexit 1\n", hit.display());
        for tool in ["curl", "git", "mkdir"] {
            self.script(dir.join(tool), &body);
        }
        Canary { dir, hit }
    }
}

/// One run of `install.sh`, started by `Sandbox::install`.
pub struct Install {
    cmd: Command,
    path_prefix: Vec<PathBuf>,
}

impl Install {
    #[must_use]
    pub fn arg(mut self, arg: impl AsRef<OsStr>) -> Self {
        self.cmd.arg(arg);
        self
    }

    #[must_use]
    pub fn env(mut self, key: &str, value: impl AsRef<OsStr>) -> Self {
        self.cmd.env(key, value);
        self
    }

    /// Puts `dir` ahead of the inherited `PATH`, as `PATH="$dir:$PATH"` does;
    /// later calls go after earlier ones.
    #[must_use]
    pub fn path_prefix(mut self, dir: impl AsRef<Path>) -> Self {
        self.path_prefix.push(dir.as_ref().to_path_buf());
        self
    }

    /// Runs the installer to completion with stdin closed.
    pub fn run(mut self) -> Output {
        if !self.path_prefix.is_empty() {
            let inherited = env::var_os("PATH").unwrap_or_default();
            let joined = env::join_paths(
                self.path_prefix
                    .iter()
                    .cloned()
                    .chain(env::split_paths(&inherited)),
            )
            .expect("join PATH");
            self.cmd.env("PATH", joined);
        }
        self.cmd.output().expect("start sh")
    }
}

/// The run's stderr as text, for assertions and failure messages.
#[must_use]
pub fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}
