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

/// A temporary workspace, removed when dropped.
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
        Self {
            dir: tempfile::tempdir().expect("create a temporary workspace"),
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

/// One run of `install.sh` under the `sh` found on `PATH` before the run.
pub struct Install {
    cmd: Command,
    path_prefix: Vec<PathBuf>,
}

#[must_use]
pub fn install() -> Install {
    let mut cmd = Command::new(which("sh").expect("sh is on PATH"));
    cmd.arg(repo_root().join("install.sh"));
    Install {
        cmd,
        path_prefix: Vec::new(),
    }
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
