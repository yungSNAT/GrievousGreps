//! Command-line options, environment validation and HTTPS URL refusals. None of
//! these runs reaches the network or installs anything.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use gg_install_tests::{Install, Sandbox, stderr, which};

#[test]
fn help_prints_usage() {
    let sb = Sandbox::create();
    let out = sb.install().arg("--help").run();
    assert!(
        out.status.success() && String::from_utf8_lossy(&out.stdout).contains("Usage: install.sh"),
        "--help failed or did not print expected usage: {}",
        out.status
    );
}

/// Stand-in `node` and `npm` that succeed, so `--from-source` gets past its
/// tool checks to the ref check on any host.
fn source_stubs(sb: &Sandbox) -> PathBuf {
    let dir = sb.path("source-stubs");
    for tool in ["node", "npm"] {
        sb.script(dir.join(tool), "#!/bin/sh\nexit 0\n");
    }
    dir
}

/// Runs `run` with the canary `curl`, `git` and `mkdir` first on `PATH` and
/// asserts that the installer refused with `message`, reached none of them
/// and left the sandbox `HOME` empty.
fn assert_refused(sb: &Sandbox, run: Install, message: &str) {
    let canary = sb.canary();
    let out = run
        .path_prefix(&canary.dir)
        .path_prefix(source_stubs(sb))
        .run();
    let err = stderr(&out);
    assert!(
        !out.status.success()
            && err.contains(message)
            && !canary.hit.exists()
            && sb.home_untouched(),
        "expected a refusal naming {message:?} with no canary hit and an empty HOME; {}: {err}",
        out.status
    );
}

/// The proxy that `Sandbox::install` sets is what stops the installer's own
/// `curl` and `git`: past the guards, both fail to connect to it.
#[test]
fn sandbox_stops_curl_and_git_at_the_closed_proxy() {
    let sb = Sandbox::create();
    for (method, tool) in [("--release-only", "curl"), ("--from-source", "git")] {
        let out = sb
            .install()
            .path_prefix(source_stubs(&sb))
            .env("GG_INSTALL_DIR", sb.path("bin"))
            .env("GG_APP_DIR", sb.path("app"))
            .arg(method)
            .arg("--version")
            .arg("v0.0.0")
            .run();
        // curl and git name the proxy host in their connect error; the
        // wording around it differs between curl versions.
        let err = stderr(&out);
        assert!(
            !out.status.success() && err.contains("127.0.0.1") && sb.home_untouched(),
            "{tool} was not stopped at the closed proxy: {err}"
        );
    }
}

#[test]
fn check_leaves_install_dir_alone() {
    let sb = Sandbox::create();
    let bin = sb.path("check-bin");
    let out = sb
        .install()
        .env("GG_INSTALL_DIR", &bin)
        .arg("--check")
        .run();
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
    let out = sb
        .install()
        .env("GG_INSTALL_DIR", &bin)
        .arg("--check")
        .run();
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
    let sb = Sandbox::create();
    assert_refused(&sb, sb.install().arg("--bogus"), "unknown option: --bogus");
}

#[test]
fn version_without_argument_rejected() {
    let sb = Sandbox::create();
    let message = "--version needs an argument.";
    assert_refused(&sb, sb.install().arg("--version"), message);
}

#[test]
fn empty_version_rejected() {
    let sb = Sandbox::create();
    let message = "--version cannot be empty.";
    assert_refused(&sb, sb.install().arg("--version").arg(""), message);
    assert_refused(&sb, sb.install().arg("--version="), message);
}

#[test]
fn empty_dir_rejected() {
    let sb = Sandbox::create();
    let message = "--dir cannot be empty.";
    assert_refused(&sb, sb.install().arg("--dir").arg(""), message);
    assert_refused(&sb, sb.install().arg("--dir="), message);
}

#[test]
fn root_app_dir_rejected_after_slash_strip() {
    let sb = Sandbox::create();
    let out = sb.install().env("GG_APP_DIR", "///").arg("--check").run();
    assert!(!out.status.success(), "GG_APP_DIR=/// accepted");
    assert!(
        stderr(&out).contains("bundle directory cannot be /"),
        "GG_APP_DIR=/// unexpected error: {}",
        stderr(&out)
    );
}

#[test]
fn invalid_refs_rejected() {
    let sb = Sandbox::create();
    let release = |r: &str| sb.install().arg("--release-only").arg("--version").arg(r);
    let source = |r: &str| sb.install().arg("--from-source").arg("--version").arg(r);
    let source_env = |r: &str| sb.install().env("GG_SOURCE_REF", r).arg("--from-source");
    let (tag, git_ref, env_ref) = (
        "invalid release version tag",
        "invalid git ref",
        "invalid GG_SOURCE_REF",
    );
    for bad in [".", "..", "-evil"] {
        assert_refused(&sb, release(bad), tag);
        assert_refused(&sb, source(bad), git_ref);
        assert_refused(&sb, source_env(bad), env_ref);
    }
    assert_refused(&sb, release("v0.28.0\nevil"), tag);
    assert_refused(&sb, source("main\nevil"), git_ref);
    assert_refused(&sb, source_env("main\nevil"), env_ref);
    assert_refused(&sb, source_env("feat.lock/branch"), env_ref);
}

#[test]
fn invalid_install_method_rejected() {
    let sb = Sandbox::create();
    let out = sb
        .install()
        .env("GG_INSTALL_METHOD", "bogus")
        .arg("--check")
        .run();
    assert!(!out.status.success(), "invalid GG_INSTALL_METHOD accepted");
}

fn link_tools(sb: &Sandbox, dir: &str, tools: &[&str]) -> PathBuf {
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
    let out = sb.install().env("PATH", &path).arg("--check").run();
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
    let out = sb.install().env("PATH", &path).arg("--check").run();
    assert!(
        !out.status.success(),
        "--check in auto mode should fail without curl"
    );
    let from_source = sb
        .install()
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
    let out = sb
        .install()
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
    let out = sb
        .install()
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
