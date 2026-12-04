//! Scratch trees and runs of `gg-index sources` for the tests.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use gg_index::json::{self, Json};

/// A folder outside any Git checkout (the build's own target folder is inside this
/// repository, where `git ls-files` would answer for the enclosing tree), removed when the
/// test ends.
pub(crate) struct Scratch(PathBuf);

impl std::ops::Deref for Scratch {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for Scratch {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        drop(fs::remove_dir_all(&self.0));
    }
}

pub(crate) fn scratch(name: &str) -> Scratch {
    let dir = std::env::temp_dir()
        .join("gg-index-sources")
        .join(format!("{name}-{}", std::process::id()));
    drop(fs::remove_dir_all(&dir));
    fs::create_dir_all(&dir).expect("scratch");
    Scratch(dir)
}

pub(crate) fn write(root: &Path, rel: &str, bytes: usize) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, vec![b'x'; bytes]).expect("write");
}

pub(crate) fn command(root: &Path, extra: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_gg-index"));
    cmd.arg("sources")
        .arg("--root")
        .arg(root)
        .arg("--out-dir")
        .arg(root.join("graft"))
        .args(extra);
    cmd
}

pub(crate) fn exec(root: &Path, extra: &[&str]) -> Output {
    command(root, extra).output().expect("spawn gg-index")
}

pub(crate) fn parse_rows(out: Output) -> Vec<String> {
    assert!(
        out.status.success(),
        "sources failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).expect("utf-8 output");
    let Json::Arr(items) = json::parse(&text).expect("json") else {
        panic!("not an array: {text}")
    };
    items
        .into_iter()
        .map(|row| match row {
            Json::Arr(v) => match v.first() {
                Some(Json::Str(rel)) => String::from_utf16(rel).expect("rel"),
                other => panic!("bad row {other:?}"),
            },
            other => panic!("bad row {other:?}"),
        })
        .collect()
}

/// The `[rel, size, mtimeMs]` rows, failing the test on a non-zero exit.
pub(crate) fn rows(root: &Path, extra: &[&str]) -> Vec<(String, f64, f64)> {
    let out = exec(root, extra);
    assert!(
        out.status.success(),
        "sources failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).expect("utf-8 output");
    let Json::Arr(items) = json::parse(&text).expect("json") else {
        panic!("not an array: {text}")
    };
    items
        .into_iter()
        .map(|row| match row {
            Json::Arr(v) => match v.as_slice() {
                [Json::Str(rel), Json::Num(size), Json::Num(mtime)] => {
                    (String::from_utf16(rel).expect("rel"), *size, *mtime)
                }
                other => panic!("bad row {other:?}"),
            },
            other => panic!("bad row {other:?}"),
        })
        .collect()
}

pub(crate) fn rels(root: &Path, extra: &[&str]) -> Vec<String> {
    rows(root, extra).into_iter().map(|r| r.0).collect()
}

pub(crate) fn git(cwd: &Path, args: &[&str]) {
    let st = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git");
    assert!(
        st.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&st.stderr)
    );
}
