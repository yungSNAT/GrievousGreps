//! TOCTOU-resistant contained file reads within an anchored root directory.

#[cfg(windows)]
#[path = "safe_io_win.rs"]
mod win;

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

const MAX_SYMLINK_HOPS: usize = 16;

enum WalkStep {
    Parent,
    Normal(OsString),
}

fn split_abs_steps(path: &Path) -> (PathBuf, VecDeque<WalkStep>) {
    let mut prefix = PathBuf::new();
    let mut steps = VecDeque::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => prefix.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => steps.push_back(WalkStep::Parent),
            Component::Normal(s) => steps.push_back(WalkStep::Normal(s.to_os_string())),
        }
    }
    (prefix, steps)
}

fn prepend_steps(queue: &mut VecDeque<WalkStep>, steps: VecDeque<WalkStep>) {
    for step in steps.into_iter().rev() {
        queue.push_front(step);
    }
}

fn follow_symlink_step(
    next: &Path,
    cur: &mut PathBuf,
    queue: &mut VecDeque<WalkStep>,
    hops: &mut usize,
    leaf_is_symlink: &mut bool,
) -> io::Result<()> {
    if queue.is_empty() {
        *leaf_is_symlink = true;
    }
    *hops += 1;
    if *hops > MAX_SYMLINK_HOPS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "symbolic link loop",
        ));
    }
    let target = fs::read_link(next)?;
    if crate::crate_source::is_network_path(&target) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing network symbolic link",
        ));
    }
    if target.is_absolute() {
        let (root, steps) = split_abs_steps(&target);
        *cur = root;
        prepend_steps(queue, steps);
        return Ok(());
    }
    #[cfg(windows)]
    if target.has_root() {
        let (root, steps) = split_abs_steps(&cur.join(&target));
        *cur = root;
        prepend_steps(queue, steps);
        return Ok(());
    }
    let (_, steps) = split_abs_steps(&target);
    prepend_steps(queue, steps);
    Ok(())
}

fn reject_network_path(path: &Path) -> io::Result<()> {
    if crate::crate_source::is_network_path(path) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing network path",
        ));
    }
    Ok(())
}

fn resolve_abs_dir_no_network(abs: &Path) -> io::Result<(PathBuf, bool)> {
    reject_network_path(abs)?;
    let (mut cur, mut queue) = split_abs_steps(abs);
    let mut hops = 0usize;
    let mut leaf_is_symlink = false;
    while let Some(step) = queue.pop_front() {
        match step {
            WalkStep::Parent => {
                cur.pop();
            }
            WalkStep::Normal(seg) => {
                let next = cur.join(&seg);
                let meta = fs::symlink_metadata(&next)?;
                if meta.file_type().is_symlink() {
                    follow_symlink_step(
                        &next,
                        &mut cur,
                        &mut queue,
                        &mut hops,
                        &mut leaf_is_symlink,
                    )?;
                } else {
                    cur = next;
                }
            }
        }
    }
    Ok((cur, leaf_is_symlink))
}

pub(crate) fn resolve_dir_no_network(dir: &Path) -> io::Result<(PathBuf, bool)> {
    reject_network_path(dir)?;
    let abs = std::path::absolute(dir)?;
    resolve_abs_dir_no_network(&abs)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileId {
    pub dev: u64,
    pub ino: u64,
}

/// Live directory handle and identity anchoring a workspace or cache root before canonicalization.
pub struct RootAnchor {
    _dir: File,
    id: FileId,
}

impl RootAnchor {
    #[must_use]
    pub fn id(&self) -> FileId {
        self.id
    }
}

pub(crate) fn rel_components(rel: &str) -> Option<Vec<&OsStr>> {
    if rel.is_empty() || rel.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => {
                let b = seg.as_encoded_bytes();
                if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                    return None;
                }
                parts.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts)
}

pub fn anchor_root(root: &Path) -> io::Result<(RootAnchor, PathBuf)> {
    let (resolved, _) = resolve_dir_no_network(root)?;
    #[cfg(unix)]
    {
        let (dir, id, canon) = unix::anchor_root(&resolved)?;
        Ok((RootAnchor { _dir: dir, id }, canon))
    }
    #[cfg(windows)]
    {
        let (dir, id, canon) = win::anchor_root(&resolved)?;
        Ok((RootAnchor { _dir: dir, id }, canon))
    }
}

/// Open a regular file strictly below `canon_root`, verifying root identity against `anchor`.
pub fn open_contained_anchored(
    canon_root: &Path,
    anchor: &RootAnchor,
    rel: &str,
    max_bytes: Option<u64>,
) -> Option<(File, fs::Metadata)> {
    let parts = rel_components(rel)?;
    #[cfg(unix)]
    {
        unix::open_contained_anchored(canon_root, anchor.id, &parts, max_bytes)
    }
    #[cfg(windows)]
    {
        win::open_contained_anchored(canon_root, anchor.id, &parts, max_bytes)
    }
}

/// Anchor `root` and open `rel` as a contained regular file.
pub fn open_contained_file(
    root: &Path,
    rel: &str,
    max_bytes: Option<u64>,
) -> Option<(File, fs::Metadata)> {
    let (anchor, canon_root) = anchor_root(root).ok()?;
    open_contained_anchored(&canon_root, &anchor, rel, max_bytes)
}

fn read_bounded_to_string(
    file: File,
    meta: &fs::Metadata,
    max_bytes: Option<u64>,
) -> Option<String> {
    if let Some(limit) = max_bytes {
        if meta.len() > limit {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .ok()?;
        if (bytes.len() as u64) > limit {
            return None;
        }
        return String::from_utf8(bytes).ok();
    }
    let mut out = String::new();
    io::BufReader::new(file).read_to_string(&mut out).ok()?;
    Some(out)
}

/// Read a contained UTF-8 regular file strictly below an anchored `canon_root`.
pub fn read_contained_anchored_to_string(
    canon_root: &Path,
    anchor: &RootAnchor,
    rel: &str,
    max_bytes: Option<u64>,
) -> Option<String> {
    let (file, meta) = open_contained_anchored(canon_root, anchor, rel, max_bytes)?;
    read_bounded_to_string(file, &meta, max_bytes)
}

/// Anchor `dir` atomically without following a symlink or reparse point at the leaf.
pub fn anchor_dir_no_follow(dir: &Path) -> io::Result<Option<(RootAnchor, PathBuf)>> {
    let clean: PathBuf = dir.components().collect();
    if clean.as_os_str().is_empty() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        let Some((fd, id, canon)) = unix::anchor_dir_no_follow(&clean)? else {
            return Ok(None);
        };
        Ok(Some((RootAnchor { _dir: fd, id }, canon)))
    }
    #[cfg(windows)]
    {
        let Some((fd, id, canon)) = win::anchor_dir_no_follow(&clean)? else {
            return Ok(None);
        };
        Ok(Some((RootAnchor { _dir: fd, id }, canon)))
    }
}

/// Enumerate sorted regular filenames strictly inside `anchor` without reopening `dir`.
pub fn list_anchored_filenames(
    anchor: &RootAnchor,
    canon_dir: &Path,
) -> io::Result<Option<Vec<String>>> {
    #[cfg(unix)]
    {
        unix::list_anchored_filenames(&anchor._dir, canon_dir, anchor.id)
    }
    #[cfg(windows)]
    {
        win::list_anchored_filenames(&anchor._dir, canon_dir, anchor.id)
    }
}

/// Read a contained UTF-8 regular file inside `root`, rejecting escapes and symlinks.
pub fn read_contained_to_string(root: &Path, rel: &str, max_bytes: Option<u64>) -> Option<String> {
    let (file, meta) = open_contained_file(root, rel, max_bytes)?;
    read_bounded_to_string(file, &meta, max_bytes)
}

#[cfg(unix)]
mod unix {
    use super::FileId;
    use rustix::fd::{AsFd, BorrowedFd};
    use rustix::fs::{CWD, Dir, FileType, Mode, OFlags, Stat, fstat, openat};
    use rustix::io::Errno;
    use std::ffi::OsStr;
    use std::fs::{self, File};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path, PathBuf};

    fn dir_open_flags(nofollow: bool) -> OFlags {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let base = OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let base = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
        if nofollow {
            base | OFlags::NOFOLLOW
        } else {
            base
        }
    }

    #[allow(clippy::unnecessary_cast)]
    fn stat_id(st: &Stat) -> FileId {
        FileId {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        }
    }

    fn step_dir(dir: BorrowedFd<'_>, seg: &OsStr) -> io::Result<File> {
        let owned =
            openat(dir, seg, dir_open_flags(true), Mode::empty()).map_err(io::Error::from)?;
        Ok(File::from(owned))
    }

    fn open_canon_dir(canon_root: &Path) -> io::Result<File> {
        let root_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
        let mut cur =
            File::from(openat(CWD, "/", root_flags, Mode::empty()).map_err(io::Error::from)?);
        for comp in canon_root.components() {
            match comp {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(seg) => cur = step_dir(cur.as_fd(), seg)?,
                Component::ParentDir | Component::Prefix(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "non-canonical root path",
                    ));
                }
            }
        }
        Ok(cur)
    }

    pub(super) fn anchor_root(root: &Path) -> io::Result<(File, FileId, PathBuf)> {
        let fd =
            openat(CWD, root, dir_open_flags(false), Mode::empty()).map_err(io::Error::from)?;
        let st = fstat(&fd).map_err(io::Error::from)?;
        let canon = fs::canonicalize(root)?;
        Ok((File::from(fd), stat_id(&st), canon))
    }

    pub(super) fn anchor_dir_no_follow(dir: &Path) -> io::Result<Option<(File, FileId, PathBuf)>> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = match openat(CWD, dir, flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT | Errno::NOTDIR | Errno::LOOP) => return Ok(None),
            Err(e) => return Err(io::Error::from(e)),
        };
        let st = fstat(&fd).map_err(io::Error::from)?;
        let id = stat_id(&st);
        let canon = match fs::canonicalize(dir) {
            Ok(c) => c,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let Ok(check) = open_canon_dir(&canon) else {
            return Ok(None);
        };
        let check_st = fstat(&check).map_err(io::Error::from)?;
        if stat_id(&check_st) != id {
            return Ok(None);
        }
        Ok(Some((File::from(fd), id, canon)))
    }

    pub(super) fn list_anchored_filenames(
        dir: &File,
        _canon_dir: &Path,
        _anchor_id: FileId,
    ) -> io::Result<Option<Vec<String>>> {
        let iter = Dir::read_from(dir)?;
        let mut out = Vec::new();
        for entry in iter {
            let entry = entry?;
            let name = OsStr::from_bytes(entry.file_name().to_bytes())
                .to_string_lossy()
                .into_owned();
            if name == "." || name == ".." {
                continue;
            }
            if !matches!(entry.file_type(), FileType::RegularFile | FileType::Unknown) {
                continue;
            }
            out.push(name);
        }
        out.sort();
        Ok(Some(out))
    }

    pub(super) fn open_contained_anchored(
        canon_root: &Path,
        anchor_id: FileId,
        parts: &[&OsStr],
        max_bytes: Option<u64>,
    ) -> Option<(File, fs::Metadata)> {
        let (leaf, ancestors) = parts.split_last()?;
        let mut cur = open_canon_dir(canon_root).ok()?;
        let root_st = fstat(&cur).ok()?;
        if stat_id(&root_st) != anchor_id {
            return None;
        }
        for seg in ancestors {
            cur = step_dir(cur.as_fd(), seg).ok()?;
        }
        let leaf_flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let leaf_fd = openat(cur.as_fd(), *leaf, leaf_flags, Mode::empty()).ok()?;
        let file = File::from(leaf_fd);
        let meta = file.metadata().ok()?;
        if !meta.file_type().is_file() || max_bytes.is_some_and(|m| meta.len() > m) {
            return None;
        }
        Some((file, meta))
    }
}

#[cfg(test)]
mod tests {
    use super::{anchor_root, open_contained_anchored, read_contained_to_string};
    use std::fs;
    use tempfile::tempdir;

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
        assert!(anchor_root(std::path::Path::new(".")).is_ok());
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
            assert!(super::resolve_dir_no_network(std::path::Path::new(bad)).is_err());
        }
    }

    #[test]
    fn resolve_dir_no_network_handles_relative_dot_and_rejects_unc_abs() {
        let (resolved, _) =
            super::resolve_dir_no_network(std::path::Path::new(".")).expect("local dot");
        assert!(resolved.is_absolute());

        for unc_dot in [
            std::path::Path::new("\\\\0.0.0.0\\share\\repo").join("."),
            std::path::PathBuf::from("//0.0.0.0/share/repo/."),
            std::path::PathBuf::from("\\\\?\\UNC\\0.0.0.0\\share\\repo\\."),
        ] {
            let err = super::resolve_abs_dir_no_network(&unc_dot).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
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
    fn rel_components_rejects_drive_prefix_segments() {
        let tmp = tempdir().expect("tmp");
        assert!(super::rel_components("sub/D:escape").is_none());
        assert!(super::rel_components("sub/../D:escape").is_none());
        assert!(super::rel_components("D:escape").is_none());
        assert!(read_contained_to_string(tmp.path(), "sub/D:escape", None).is_none());
        assert!(read_contained_to_string(tmp.path(), "sub/../D:escape", None).is_none());
        assert!(read_contained_to_string(tmp.path(), "D:escape", None).is_none());
    }
}
