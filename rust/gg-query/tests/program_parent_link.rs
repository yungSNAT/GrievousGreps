//! `..` after a link in an absolute program path is taken as the system takes it.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};

use gg_query::program::locate_program;
use tempfile::tempdir;

#[test]
fn dotdot_after_a_link_is_judged_from_the_link_target() {
    let tmp = tempdir().expect("tempdir");
    let top = tmp.path();
    let bin = top.join("deep").join("node_modules").join(".bin");
    fs::create_dir_all(&bin).expect("mkdir .bin");
    let tool = bin.join("tool");
    fs::write(&tool, b"#!/bin/sh\nexit 0\n").expect("write tool");
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).expect("chmod tool");
    fs::create_dir_all(top.join("deep").join("node_modules").join("x")).expect("mkdir x");
    fs::create_dir_all(top.join("r")).expect("mkdir r");
    symlink(
        top.join("deep").join("node_modules").join("x"),
        top.join("r").join("lk"),
    )
    .expect("symlink lk");
    let elsewhere = top.join("elsewhere");
    fs::create_dir_all(&elsewhere).expect("mkdir elsewhere");

    // The system opens deep/node_modules/.bin/tool, a package runner's folder, though the path cleaned reads r/.bin.
    let written = format!("{}/r/lk/../.bin/tool", top.display());
    assert!(locate_program(&written, &elsewhere).is_err());
}
