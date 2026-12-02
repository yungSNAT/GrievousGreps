use super::{WalkContext, read_build_config};
use std::fs;
use tempfile::tempdir;

#[test]
fn read_build_config_reads_regular_and_skips_oversized() {
    let tmp = tempdir().expect("tmp");
    let root = tmp.path().join("ws");
    fs::create_dir_all(root.join(".graft")).expect("mkdir");
    fs::write(
        root.join(".graft").join("config.json"),
        r#"{"includeDirs":["vendor"],"followSubmodules":true,"followNestedRepos":true}"#,
    )
    .expect("write cfg");

    let ctx = WalkContext::open(&root).expect("ctx");
    let cfg = read_build_config(&ctx);
    assert_eq!(cfg.include_dirs, vec!["vendor"]);
    assert!(cfg.follow_submodules);
    assert!(cfg.follow_nested_repos);

    fs::write(
        root.join(".graft").join("config.json"),
        vec![b' '; 1024 * 1024 + 8],
    )
    .expect("huge");
    let fallback = read_build_config(&ctx);
    assert!(fallback.include_dirs.is_empty());
    assert!(!fallback.follow_submodules);
    assert!(!fallback.follow_nested_repos);
}

#[cfg(unix)]
#[test]
fn read_build_config_rejects_symlinks_and_root_swap_on_unix() {
    use std::os::unix::fs::symlink;

    let tmp = tempdir().expect("tmp");
    let outside = tmp.path().join("outside");
    let alt = tmp.path().join("alt-ws");
    fs::create_dir_all(&outside).expect("outside");
    fs::create_dir_all(alt.join(".graft")).expect("alt");
    fs::write(
        outside.join("config.json"),
        r#"{"includeDirs":["vendor"],"followSubmodules":true}"#,
    )
    .expect("out cfg");
    fs::write(
        alt.join(".graft").join("config.json"),
        r#"{"followNestedRepos":true}"#,
    )
    .expect("alt cfg");

    let ws_sym_file = tmp.path().join("ws-sym-file");
    fs::create_dir_all(ws_sym_file.join(".graft")).expect("sym file dir");
    symlink(
        outside.join("config.json"),
        ws_sym_file.join(".graft").join("config.json"),
    )
    .expect("sym file");
    let ctx_file = WalkContext::open(&ws_sym_file).expect("ctx file");
    assert!(!read_build_config(&ctx_file).follow_submodules);

    let ws_sym_dir = tmp.path().join("ws-sym-dir");
    fs::create_dir_all(&ws_sym_dir).expect("sym dir");
    symlink(&outside, ws_sym_dir.join(".graft")).expect("sym dir");
    let ctx_dir = WalkContext::open(&ws_sym_dir).expect("ctx dir");
    assert!(read_build_config(&ctx_dir).include_dirs.is_empty());

    let ws_swap = tmp.path().join("ws-swap");
    fs::create_dir_all(&ws_swap).expect("ws swap");
    let ctx_swap = WalkContext::open(&ws_swap).expect("ctx swap");
    fs::rename(&ws_swap, tmp.path().join("ws-old")).expect("mv1");
    fs::rename(&alt, &ws_swap).expect("mv2");
    assert!(!read_build_config(&ctx_swap).follow_nested_repos);
}

#[cfg(windows)]
#[test]
fn read_build_config_rejects_junction_dir_and_root_swap_on_windows() {
    use std::process::Command;

    let tmp = tempdir().expect("tmp");
    let outside = tmp.path().join("outside");
    let ws = tmp.path().join("ws");
    fs::create_dir_all(&outside).expect("outside");
    fs::create_dir_all(&ws).expect("ws");
    fs::write(outside.join("config.json"), r#"{"includeDirs":["vendor"]}"#).expect("out cfg");

    let st = Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(ws.join(".graft"))
        .arg(&outside)
        .status()
        .expect("mklink");
    assert!(st.success());

    let ctx = WalkContext::open(&ws).expect("ctx");
    assert!(read_build_config(&ctx).include_dirs.is_empty());
    assert!(fs::rename(&ws, tmp.path().join("ws-moved")).is_err());
}

#[cfg(unix)]
#[test]
fn canonical_walk_root_rejects_network_and_unc_symlink_targets() {
    use super::canonical_walk_root;
    use std::path::Path;
    let tmp = tempdir().expect("tmp");
    let real_dir = tmp.path().join("real-repo");
    fs::create_dir_all(&real_dir).expect("mkdir real");
    let link = tmp.path().join("unc-root");
    std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\repo", &link).expect("symlink");
    assert_eq!(canonical_walk_root(&link), None);
    assert!(WalkContext::open(&link).is_none());
    assert_eq!(
        canonical_walk_root(&link.join("..").join("real-repo")),
        None
    );
    for bad in [
        "\\\\0.0.0.0\\share\\repo",
        "//0.0.0.0/share/repo",
        "\\\\.\\pipe\\x",
        "smb://0.0.0.0/share/repo",
    ] {
        assert_eq!(canonical_walk_root(Path::new(bad)), None);
        assert!(WalkContext::open(Path::new(bad)).is_none());
    }
}

#[cfg(unix)]
#[test]
fn canonical_walk_root_rejects_multihop_cycles_and_resolves_local_dir_links() {
    use super::canonical_walk_root;
    let tmp = tempdir().expect("tmp");
    let hop1 = tmp.path().join("hop1");
    let hop2 = tmp.path().join("hop2");
    std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\hop", &hop2).expect("hop2");
    std::os::unix::fs::symlink("hop2", &hop1).expect("hop1");
    assert_eq!(canonical_walk_root(&hop1), None);

    let sub_unc = tmp.path().join("sub-unc");
    let via_sub = tmp.path().join("via-sub");
    std::os::unix::fs::symlink("\\\\0.0.0.0\\share\\evil", &sub_unc).expect("sub_unc");
    std::os::unix::fs::symlink("sub-unc/target", &via_sub).expect("via_sub");
    assert_eq!(canonical_walk_root(&via_sub), None);
    assert_eq!(canonical_walk_root(&sub_unc.join("target")), None);

    let cyc_a = tmp.path().join("cyc-a");
    let cyc_b = tmp.path().join("cyc-b");
    std::os::unix::fs::symlink(&cyc_b, &cyc_a).expect("cyc_a");
    std::os::unix::fs::symlink(&cyc_a, &cyc_b).expect("cyc_b");
    assert_eq!(canonical_walk_root(&cyc_a), None);

    let real_dir = tmp.path().join("real-repo");
    fs::create_dir_all(&real_dir).expect("mkdir real");
    let reg_file = tmp.path().join("file.txt");
    fs::write(&reg_file, "x").expect("write reg");
    assert_eq!(canonical_walk_root(&reg_file), None);

    let local_link = tmp.path().join("local-root");
    std::os::unix::fs::symlink(&real_dir, &local_link).expect("local symlink");
    assert_eq!(
        canonical_walk_root(&local_link),
        Some(fs::canonicalize(&real_dir).expect("canon real"))
    );
}
