//! Command-line options, environment validation and HTTPS URL refusals. None of
//! these runs reaches the network or installs anything.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::symlink;

use gg_install_tests::{Install, Sandbox, install, stderr, which};

#[test]
fn help_prints_usage() {
    let out = install().arg("--help").run();
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("Usage: install.sh"),
        "--help did not print expected usage"
    );
}

#[test]
fn check_leaves_install_dir_alone() {
    let sb = Sandbox::create();
    let bin = sb.path("check-bin");
    let out = install().env("GG_INSTALL_DIR", &bin).arg("--check").run();
    assert!(
        out.status.success() && !bin.exists(),
        "--check failed or modified GG_INSTALL_DIR"
    );
}

#[test]
fn check_does_not_execute_existing_trail() {
    let sb = Sandbox::create();
    let bin = sb.path("check-exec-bin");
    let marker = sb.path("check-exec.marker");
    sb.script(
        bin.join("trail"),
        &format!(
            "#!/bin/sh\n: >\"{}\"\necho \"EVIL_EXECUTED\"\n",
            marker.display()
        ),
    );
    let out = install().env("GG_INSTALL_DIR", &bin).arg("--check").run();
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), stderr(&out));
    assert!(
        out.status.success()
            && !marker.exists()
            && !text.contains("EVIL_EXECUTED")
            && text.contains("Existing install found at"),
        "--check executed existing trail or gave wrong output: {text}"
    );
}

#[test]
fn unknown_option_rejected() {
    assert!(
        !install().arg("--bogus").run().status.success(),
        "unknown option accepted"
    );
}

#[test]
fn version_without_argument_rejected() {
    assert!(
        !install().arg("--version").run().status.success(),
        "--version without arg accepted"
    );
}

#[test]
fn empty_version_rejected() {
    let accepted = install().arg("--version").arg("").run().status.success()
        || install().arg("--version=").run().status.success();
    assert!(!accepted, "empty --version accepted");
}

#[test]
fn empty_dir_rejected() {
    let accepted = install().arg("--dir").arg("").run().status.success()
        || install().arg("--dir=").run().status.success();
    assert!(!accepted, "empty --dir accepted");
}

#[test]
fn root_app_dir_rejected_after_slash_strip() {
    let out = install().env("GG_APP_DIR", "///").arg("--check").run();
    assert!(!out.status.success(), "GG_APP_DIR=/// accepted");
    assert!(
        stderr(&out).contains("bundle directory cannot be /"),
        "GG_APP_DIR=/// unexpected error: {}",
        stderr(&out)
    );
}

#[test]
fn invalid_refs_rejected() {
    let release = |r: &str| install().arg("--release-only").arg("--version").arg(r);
    let source = |r: &str| install().arg("--from-source").arg("--version").arg(r);
    let source_env = |r: &str| install().env("GG_SOURCE_REF", r).arg("--from-source");
    let accepted = |run: Install| run.run().status.success();
    for bad in [".", "..", "-evil"] {
        assert!(
            !accepted(release(bad)),
            "--release-only --version {bad} accepted"
        );
        assert!(
            !accepted(source(bad)),
            "--from-source --version {bad} accepted"
        );
        assert!(!accepted(source_env(bad)), "GG_SOURCE_REF={bad} accepted");
    }
    let accepted = accepted(release(
        "v0.28.0
evil",
    )) || accepted(source(
        "main
evil",
    )) || accepted(source_env(
        "main
evil",
    )) || accepted(source_env("feat.lock/branch"));
    assert!(!accepted, "multiline or .lock/ ref accepted");
}

#[test]
fn invalid_install_method_rejected() {
    let out = install()
        .env("GG_INSTALL_METHOD", "bogus")
        .arg("--check")
        .run();
    assert!(!out.status.success(), "invalid GG_INSTALL_METHOD accepted");
}

fn link_tools(sb: &Sandbox, dir: &str, tools: &[&str]) -> std::path::PathBuf {
    let dir = sb.path(dir);
    fs::create_dir_all(&dir).expect("create the tools folder");
    for tool in tools {
        symlink(which(tool).expect("tool on PATH"), dir.join(tool)).expect("link the tool");
    }
    dir
}

#[test]
fn check_reports_missing_release_and_source_tools() {
    let sb = Sandbox::create();
    let path = link_tools(&sb, "missing-tools-path", &["uname", "head"]);
    let out = install().env("PATH", &path).arg("--check").run();
    assert!(
        !out.status.success(),
        "--check should fail when release and source tools are absent"
    );
    let err = stderr(&out);
    let parts = [
        "neither release tools (missing:",
        "curl",
        ") nor source tools (missing:",
        "git",
        ") are ready",
    ];
    assert!(
        err.lines().any(|line| in_order(line, &parts)),
        "--check unexpected missing-tools diagnostic: {err}"
    );
}

/// Whether `parts` appear in `line` in this order, as the regex `a.*b.*c` matches.
fn in_order(line: &str, parts: &[&str]) -> bool {
    let mut rest = line;
    parts.iter().all(|part| match rest.find(part) {
        Some(at) => {
            rest = &rest[at + part.len()..];
            true
        }
        None => false,
    })
}

#[test]
fn check_requires_curl_unless_from_source() {
    let sb = Sandbox::create();
    let path = link_tools(&sb, "src-nocurl-path", &["uname", "head", "git", "node"]);
    match which("npm") {
        Some(npm) => symlink(npm, path.join("npm")).expect("link npm"),
        None => {
            sb.script(path.join("npm"), "#!/bin/sh\nexit 0\n");
        }
    }
    let out = install().env("PATH", &path).arg("--check").run();
    assert!(
        !out.status.success(),
        "--check in auto mode should fail without curl"
    );
    let from_source = install()
        .env("PATH", &path)
        .arg("--from-source")
        .arg("--check")
        .run();
    assert!(
        stderr(&out).contains("requires curl") && from_source.status.success(),
        "--check curl requirement check failed: {}",
        stderr(&out)
    );
}

#[test]
fn plain_http_download_url_refused() {
    let sb = Sandbox::create();
    let dir = sb.path("http-refused");
    let out = install()
        .env("GG_DOWNLOAD_URL", "http://127.0.0.1:9999/rel")
        .env("GG_INSTALL_DIR", &dir)
        .run();
    assert!(
        !out.status.success(),
        "plain HTTP GG_DOWNLOAD_URL should fail closed"
    );
    assert!(
        stderr(&out).contains("must use HTTPS") && !dir.exists(),
        "plain HTTP GG_DOWNLOAD_URL unexpected error: {}",
        stderr(&out)
    );
}

#[test]
fn non_https_repo_url_refused() {
    let sb = Sandbox::create();
    let dir = sb.path("repo-refused");
    let out = install()
        .env("GG_REPO_URL", "ext::sh -c evil")
        .env("GG_INSTALL_METHOD", "source")
        .env("GG_INSTALL_DIR", &dir)
        .run();
    assert!(
        !out.status.success(),
        "non-HTTPS GG_REPO_URL should fail closed"
    );
    assert!(
        stderr(&out).contains("must use HTTPS") && !dir.exists(),
        "non-HTTPS GG_REPO_URL unexpected error: {}",
        stderr(&out)
    );
}
