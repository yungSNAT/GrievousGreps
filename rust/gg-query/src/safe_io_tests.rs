use super::{
    WalkFs, anchor_root, open_contained_anchored, read_bounded_to_string, read_contained_to_string,
};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tempfile::tempdir;

struct MapWalkFs {
    links: HashMap<String, String>,
    dirs: HashMap<String, bool>,
}

impl WalkFs for MapWalkFs {
    fn is_symlink(&self, p: &Path) -> io::Result<bool> {
        let key = p.to_string_lossy().replace('\\', "/");
        if self.links.contains_key(&key) {
            return Ok(true);
        }
        if *self.dirs.get(&key).unwrap_or(&false) {
            return Ok(false);
        }
        Err(io::Error::new(io::ErrorKind::NotFound, "missing"))
    }

    fn read_link(&self, p: &Path) -> io::Result<PathBuf> {
        let key = p.to_string_lossy().replace('\\', "/");
        self.links
            .get(&key)
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "missing link"))
    }
}

#[test]
fn rejects_traversal_and_reads_valid_contained_file() {
    let tmp = tempdir().expect("tmp");
    let root = tmp.path().join("ws");
    fs::create_dir_all(root.join("src")).expect("mkdir");
    fs::write(root.join("src").join("a.ts"), "export const x = 1;\n").expect("write");
    fs::write(tmp.path().join("secret.txt"), "top secret\n").expect("secret");

    assert!(read_contained_to_string(&root, "../secret.txt", None).is_none());
    assert!(read_contained_to_string(&root, "", None).is_none());
    let body = read_contained_to_string(&root, "src/a.ts", Some(1024)).expect("read");
    assert!(body.contains("export const x = 1;"));
    assert!(read_contained_to_string(&root, "src/a.ts", Some(4)).is_none());
}

#[test]
fn mismatched_root_anchor_is_rejected() {
    let tmp = tempdir().expect("tmp");
    let ws1 = tmp.path().join("ws1");
    let ws2 = tmp.path().join("ws2");
    fs::create_dir_all(&ws1).expect("ws1");
    fs::create_dir_all(&ws2).expect("ws2");
    fs::write(ws1.join("a.ts"), "1").expect("w1");
    fs::write(ws2.join("a.ts"), "2").expect("w2");

    let (anchor1, _) = anchor_root(&ws1).expect("anchor1");
    let (_anchor2, canon2) = anchor_root(&ws2).expect("anchor2");
    assert!(open_contained_anchored(&canon2, &anchor1, "a.ts", None).is_none());
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_and_root_swap_on_unix() {
    use std::os::unix::fs::symlink;

    let tmp = tempdir().expect("tmp");
    let outside = tmp.path().join("outside");
    let root = tmp.path().join("ws");
    let alt = tmp.path().join("ws-alt");
    fs::create_dir_all(&outside).expect("out");
    fs::create_dir_all(root.join("sub")).expect("sub");
    fs::create_dir_all(&alt).expect("alt");
    fs::write(outside.join("secret.ts"), "secret").expect("secret");
    fs::write(root.join("sub").join("ok.ts"), "ok").expect("ok");
    fs::write(alt.join("pwn.ts"), "pwn").expect("pwn");

    symlink(outside.join("secret.ts"), root.join("leaf-link.ts")).expect("leaf");
    symlink(&outside, root.join("dir-link")).expect("dir");
    assert!(read_contained_to_string(&root, "leaf-link.ts", None).is_none());
    assert!(read_contained_to_string(&root, "dir-link/secret.ts", None).is_none());

    let (anchor, canon_root) = anchor_root(&root).expect("anchor");
    fs::rename(&root, tmp.path().join("ws-old")).expect("mv1");
    fs::rename(&alt, &root).expect("mv2");
    assert!(open_contained_anchored(&canon_root, &anchor, "pwn.ts", None).is_none());

    let fifo_root = tmp.path().join("ws-fifo");
    fs::create_dir_all(&fifo_root).expect("fifo root");
    let fifo_path = fifo_root.join("pipe.txt");
    let status = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("mkfifo");
    assert!(status.success());
    assert!(read_contained_to_string(&fifo_root, "pipe.txt", None).is_none());
}

#[cfg(unix)]
#[test]
fn rejects_unc_dotdot_and_cyclic_symlinks_on_unix() {
    use std::os::unix::fs::symlink;

    let tmp = tempdir().expect("tmp");
    let real_ws = tmp.path().join("ws");
    fs::create_dir_all(&real_ws).expect("ws");
    let unc_root = tmp.path().join("unc-root");
    symlink("\\\\0.0.0.0\\share\\ws", &unc_root).expect("unc root");
    assert!(anchor_root(&unc_root).is_err());
    assert!(anchor_root(&unc_root.join("..").join("ws")).is_err());

    let hop2 = tmp.path().join("hop2");
    let hop1 = tmp.path().join("hop1");
    symlink("\\\\0.0.0.0\\share\\ws", &hop2).expect("hop2");
    symlink("hop2", &hop1).expect("hop1");
    assert!(anchor_root(&hop1).is_err());

    let via_sub = tmp.path().join("via-sub");
    symlink(unc_root.join("target"), &via_sub).expect("via_sub");
    assert!(anchor_root(&via_sub).is_err());
    assert!(anchor_root(&unc_root.join("target")).is_err());

    let cyc_a = tmp.path().join("cyc-a");
    let cyc_b = tmp.path().join("cyc-b");
    symlink(&cyc_b, &cyc_a).expect("cyc_a");
    symlink(&cyc_a, &cyc_b).expect("cyc_b");
    assert!(anchor_root(&cyc_a).is_err());

    let dot_link = tmp.path().join("dot-root");
    symlink("./ws/../ws", &dot_link).expect("dot root");
    assert!(anchor_root(&dot_link).is_ok());
    assert!(anchor_root(Path::new(".")).is_ok());
}

#[test]
fn resolve_dir_no_network_rejects_direct_network_inputs() {
    for bad in [
        "\\\\0.0.0.0\\share\\repo",
        "//0.0.0.0/share/repo",
        "\\\\.\\pipe\\x",
        "\\??\\UNC\\0.0.0.0\\share\\repo",
        "smb://0.0.0.0/share/repo",
        "cifs://0.0.0.0/share/repo",
        "nfs://0.0.0.0/share/repo",
        "file://0.0.0.0/share/repo",
    ] {
        assert!(super::resolve_dir_no_network(Path::new(bad)).is_err());
    }
}

#[test]
fn resolve_dir_no_network_handles_relative_dot_and_rejects_unc_abs() {
    let (resolved, _) = super::resolve_dir_no_network(Path::new(".")).expect("local dot");
    assert!(resolved.is_absolute());

    for unc_dot in [
        Path::new("\\\\0.0.0.0\\share\\repo").join("."),
        PathBuf::from("//0.0.0.0/share/repo/."),
        PathBuf::from("\\\\?\\UNC\\0.0.0.0\\share\\repo\\."),
    ] {
        let err = super::resolve_abs_dir(&unc_dot, false).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }
}

#[test]
fn resolve_dir_allow_same_share_validates_same_share_and_rejects_escapes() {
    let mut fs_map = MapWalkFs {
        links: HashMap::new(),
        dirs: HashMap::new(),
    };
    for d in [
        "//host/share/sub",
        "//host/share/sub/rel",
        "//host/share/other",
        "//host/share/other/repo",
    ] {
        fs_map.dirs.insert(d.to_string(), true);
    }
    for (k, v) in [
        ("//host/share/sub/link", "//host/share/other"),
        ("//host/share/sub/rel-link", "../other"),
        ("//host/share/sub/cross", "//evil/share/x"),
        ("//host/share/sub/smb", "smb://evil/share/x"),
        ("//host/share/sub/up", "../../escape"),
        ("//host/share/sub/abs", "/etc/passwd"),
    ] {
        fs_map.links.insert(k.to_string(), v.to_string());
    }
    for case in [
        "//host/share/sub/link/repo",
        "//host/share/sub/rel-link/repo",
    ] {
        let (ok, _) = super::resolve_abs_dir_with(Path::new(case), true, &fs_map).unwrap();
        assert!(
            ok.to_string_lossy()
                .replace('\\', "/")
                .ends_with("/other/repo")
        );
    }

    for bad in [
        "//host/share/sub/cross",
        "//host/share/sub/smb",
        "//host/share/sub/up",
        "//host/share/sub/abs",
        "smb://host/share/x",
        "//host/share/a/../..",
    ] {
        let err = super::resolve_abs_dir_with(Path::new(bad), true, &fs_map).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "bad: {bad}");
    }
    assert!(super::resolve_dir_allow_same_share(Path::new(".")).is_ok());
    assert!(super::resolve_dir_allow_same_share(Path::new("smb://0.0.0.0/share/x")).is_err());
}

#[test]
fn resolve_abs_dir_no_share_rejects_unc_and_handles_win_root_link() {
    let mut links = HashMap::new();
    let mut dirs = HashMap::new();
    let root_key = if cfg!(windows) { "C:/ws" } else { "/ws" };
    dirs.insert(root_key.to_string(), true);
    dirs.insert(format!("{root_key}/sub"), true);
    links.insert(format!("{root_key}/unc"), "//0.0.0.0/share/x".to_string());
    if cfg!(windows) {
        links.insert("C:/ws/rlink".to_string(), "\\ws\\sub".to_string());
    }
    let fs_map = MapWalkFs { links, dirs };
    let abs_unc = if cfg!(windows) {
        "C:\\ws\\unc"
    } else {
        "/ws/unc"
    };
    assert!(super::resolve_abs_dir_with(Path::new(abs_unc), false, &fs_map).is_err());
    if cfg!(windows) {
        let (res, _) =
            super::resolve_abs_dir_with(Path::new("C:\\ws\\rlink"), false, &fs_map).unwrap();
        assert!(res.to_string_lossy().ends_with("sub"));
    }
}

#[cfg(windows)]
#[test]
fn rejects_junction_and_blocks_anchored_root_rename_on_windows() {
    use std::process::Command;

    let tmp = tempdir().expect("tmp");
    let outside = tmp.path().join("outside");
    let root = tmp.path().join("ws");
    fs::create_dir_all(&outside).expect("out");
    fs::create_dir_all(&root).expect("root");
    fs::write(outside.join("secret.ts"), "secret").expect("secret");
    fs::write(root.join("ok.ts"), "ok").expect("ok");

    let link = root.join("junc");
    let st = Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(&link)
        .arg(&outside)
        .status()
        .expect("mklink");
    assert!(st.success());
    assert!(read_contained_to_string(&root, "junc/secret.ts", None).is_none());

    let (anchor, canon_root) = anchor_root(&root).expect("anchor");
    assert!(fs::rename(&root, tmp.path().join("ws-moved")).is_err());
    assert!(open_contained_anchored(&canon_root, &anchor, "ok.ts", None).is_some());
}

#[test]
fn rel_components_rejects_drive_prefix_segments_and_keeps_posix_backslash() {
    let tmp = tempdir().expect("tmp");
    assert!(super::rel_components("sub/D:escape").is_none());
    assert!(super::rel_components("sub/../D:escape").is_none());
    assert!(super::rel_components("D:escape").is_none());
    assert!(read_contained_to_string(tmp.path(), "sub/D:escape", None).is_none());
    assert!(read_contained_to_string(tmp.path(), "sub/../D:escape", None).is_none());
    assert!(read_contained_to_string(tmp.path(), "D:escape", None).is_none());

    #[cfg(unix)]
    {
        let p = format!("{}/\\foo.md", tmp.path().display());
        fs::write(&p, "ok").expect("write");
        assert_eq!(
            super::rel_components("\\foo.md").unwrap(),
            vec![std::ffi::OsStr::new("\\foo.md")]
        );
        assert_eq!(
            read_contained_to_string(tmp.path(), "\\foo.md", None).as_deref(),
            Some("ok")
        );
    }
}

#[test]
fn validate_normal_seg_rejects_empty_drive_and_non_normal() {
    use std::ffi::OsStr;

    assert!(super::validate_normal_seg(OsStr::new("")).is_err());
    assert!(super::validate_normal_seg(OsStr::new("D:escape")).is_err());
    assert!(super::validate_normal_seg(OsStr::new("..")).is_err());
    assert!(super::validate_normal_seg(OsStr::new("a/b")).is_err());
    assert!(super::validate_normal_seg(OsStr::new("ok")).is_ok());
}

#[test]
fn resolve_abs_dir_rejects_drive_prefix_segments_before_probing() {
    use std::cell::Cell;

    struct CountingFs {
        probes: Cell<usize>,
    }
    impl WalkFs for CountingFs {
        fn is_symlink(&self, p: &Path) -> io::Result<bool> {
            self.probes.set(self.probes.get() + 1);
            let s = p.to_string_lossy().replace('\\', "/");
            Ok(s.ends_with("/link"))
        }

        fn read_link(&self, _p: &Path) -> io::Result<PathBuf> {
            Ok(PathBuf::from("D:escape"))
        }
    }

    let fs_count = CountingFs {
        probes: Cell::new(0),
    };
    assert!(
        super::resolve_abs_dir_with(Path::new("//host/share/D:escape"), true, &fs_count).is_err()
    );
    assert_eq!(fs_count.probes.get(), 0);

    assert!(
        super::resolve_abs_dir_with(Path::new("//host/share/sub/D:escape"), true, &fs_count)
            .is_err()
    );
    assert_eq!(fs_count.probes.get(), 1);
    assert!(super::resolve_abs_dir_with(Path::new("//host/share/link"), true, &fs_count).is_err());

    let local_root = if cfg!(windows) { "C:\\ws" } else { "/ws" };
    assert!(
        super::resolve_abs_dir_with(
            &PathBuf::from(format!("{local_root}/D:escape")),
            false,
            &fs_count,
        )
        .is_err()
    );
    assert!(
        super::resolve_abs_dir_with(&Path::new(local_root).join("link"), false, &fs_count).is_err()
    );
}

#[test]
fn resolve_abs_dir_handles_unc_parent_escape_and_symlink_loop() {
    struct LoopAndParentFs;
    impl WalkFs for LoopAndParentFs {
        fn is_symlink(&self, p: &Path) -> io::Result<bool> {
            let s = p.to_string_lossy();
            Ok(s.ends_with("loop") || s.ends_with("up"))
        }

        fn read_link(&self, p: &Path) -> io::Result<PathBuf> {
            if p.to_string_lossy().ends_with("loop") {
                Ok(PathBuf::from("loop"))
            } else {
                Ok(PathBuf::from("../.."))
            }
        }
    }

    let loop_err = super::resolve_abs_dir_with(Path::new("/ws/./loop"), false, &LoopAndParentFs);
    assert!(loop_err.is_err());
    let up_err =
        super::resolve_abs_dir_with(Path::new("//host/share/sub/up"), true, &LoopAndParentFs);
    assert!(up_err.is_err());
}

#[test]
fn read_bounded_enforces_metadata_and_post_stat_growth_caps() {
    let tmp = tempdir().expect("tmp");
    let path = tmp.path().join("grow.txt");
    fs::write(&path, "123456").expect("write");
    let f1 = File::open(&path).expect("open");
    let m1 = f1.metadata().expect("meta");
    assert!(read_bounded_to_string(f1, &m1, Some(3)).is_none());

    fs::write(&path, "ab").expect("shrink");
    let f2 = File::open(&path).expect("open2");
    let m2 = f2.metadata().expect("meta2");
    assert_eq!(m2.len(), 2);
    let mut w = OpenOptions::new().append(true).open(&path).expect("append");
    w.write_all(b"cdefgh").expect("grow");
    w.flush().expect("flush");
    assert!(read_bounded_to_string(f2, &m2, Some(4)).is_none());
}

#[cfg(unix)]
#[test]
fn open_canon_dir_rejects_parent_dir_component() {
    let err = super::unix::open_canon_dir(std::path::Path::new("/../tmp"))
        .expect_err("non-canonical path must fail");
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    assert!(err.to_string().contains("non-canonical root path"));
}
