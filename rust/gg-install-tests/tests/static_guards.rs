//! Text guards on `install.sh` and the README bootstrap command: each fails if
//! a security or robustness measure is removed from the script.

use std::fs;

use gg_install_tests::repo_root;

fn read(name: &str) -> String {
    fs::read_to_string(repo_root().join(name)).expect("read the file")
}

fn has_line(text: &str, line: &str) -> bool {
    text.lines().any(|l| l == line)
}

fn guard(label: &str, found: bool) {
    assert!(found, "missing regression guard: {label}");
}

#[test]
fn strict_shell_options() {
    guard(
        "strict shell options (set -eu)",
        has_line(&read("install.sh"), "set -eu"),
    );
}

#[test]
fn single_main_entrypoint() {
    guard(
        "single main entrypoint on last line",
        has_line(&read("install.sh"), "main \"$@\""),
    );
}

#[test]
fn curl_https_only() {
    guard(
        "curl -q HTTPS-only transport",
        read("install.sh").contains("curl -q --proto '=https' --proto-redir '=https' --tlsv1.2"),
    );
}

#[test]
fn readme_bootstrap_https_only() {
    guard(
        "README bootstrap uses curl -q HTTPS-only flags",
        read("README.md")
            .contains("curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL"),
    );
}

#[test]
fn git_https_only() {
    guard(
        "Git config isolated and HTTPS-only",
        read("install.sh").contains("GIT_ALLOW_PROTOCOL=https"),
    );
}

#[test]
fn git_ssl_no_verify_unset() {
    guard(
        "GIT_SSL_NO_VERIFY unset and http.sslVerify=true enforced",
        read("install.sh").contains("unset GIT_SSL_NO_VERIFY"),
    );
}

#[test]
fn git_clone_ssl_verify() {
    guard(
        "git clone passes -c http.sslVerify=true",
        read("install.sh").contains("git -c http.sslVerify=true clone"),
    );
}

#[test]
fn signal_reentry_suppressed() {
    guard(
        "signal re-entry suppression in cleanup/on_signal",
        read("install.sh").contains("trap '' HUP INT TERM"),
    );
}

#[test]
fn sha256_hex_check() {
    guard(
        "SHA-256 length=64 hex check",
        read("install.sh").contains("length(found) == 64 && found ~ /^[0-9a-f]+$/"),
    );
}

#[test]
fn tar_traversal_check() {
    guard(
        "CWE-22 path traversal check (non-piped tar)",
        read("install.sh").contains(r#"tar -tzf "$archive" </dev/null >"$tar_list""#),
    );
}

#[test]
fn tar_entry_type_check() {
    guard(
        "non-regular tar entry rejection (non-piped tar)",
        read("install.sh").contains(r#"tar -tvzf "$archive" </dev/null >"$tar_verbose""#),
    );
}

#[test]
fn staged_graft_smoke_check() {
    let found = read("install.sh").lines().any(|line| {
        line.find("graft.js")
            .is_some_and(|at| line[at..].contains("--version"))
    });
    guard("staged graft smoke check", found);
}

#[test]
fn source_build_skips_install_scripts() {
    guard(
        "source build skips third-party install scripts",
        read("install.sh").contains("npm ci --ignore-scripts --no-audit --no-fund"),
    );
}
