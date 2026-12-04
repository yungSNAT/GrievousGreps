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

trait WalkFs {
    fn is_symlink(&self, p: &Path) -> io::Result<bool>;
    fn read_link(&self, p: &Path) -> io::Result<PathBuf>;
}

struct RealWalkFs;

impl WalkFs for RealWalkFs {
    fn is_symlink(&self, p: &Path) -> io::Result<bool> {
        Ok(fs::symlink_metadata(p)?.file_type().is_symlink())
    }
    fn read_link(&self, p: &Path) -> io::Result<PathBuf> {
        fs::read_link(p)
    }
}

struct WalkState {
    cur: PathBuf,
    queue: VecDeque<WalkStep>,
    depth: usize,
    hops: usize,
    leaf_is_symlink: bool,
    share: Option<(String, PathBuf)>,
}

fn invalid_input(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

fn validate_normal_seg(seg: &OsStr) -> io::Result<()> {
    let b = seg.as_encoded_bytes();
    let mut comps = Path::new(seg).components();
    let single_normal = matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(_)), None)
    );
    if !single_normal
        || b.contains(&0)
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
    {
        return Err(invalid_input("refusing unsafe path component"));
    }
    Ok(())
}

fn follow_network_symlink(target: &Path, st: &mut WalkState) -> io::Result<()> {
    let Some((expected_key, share_root)) = &st.share else {
        return Err(invalid_input("refusing network symbolic link"));
    };
    let Some((target_key, _, rest)) = crate::crate_source::parse_unc_share(target) else {
        return Err(invalid_input("refusing network symbolic link"));
    };
    if &target_key != expected_key {
        return Err(invalid_input("refusing network symbolic link"));
    }
    st.cur = share_root.clone();
    st.depth = 0;
    let steps = rest
        .into_iter()
        .map(|s| WalkStep::Normal(OsString::from(s)))
        .collect();
    prepend_steps(&mut st.queue, steps);
    Ok(())
}

fn follow_symlink_step(next: &Path, st: &mut WalkState, walk_fs: &dyn WalkFs) -> io::Result<()> {
    if st.queue.is_empty() {
        st.leaf_is_symlink = true;
    }
    st.hops += 1;
    if st.hops > MAX_SYMLINK_HOPS {
        return Err(invalid_input("symbolic link loop"));
    }
    let target = walk_fs.read_link(next)?;
    if crate::crate_source::is_network_path(&target) {
        return follow_network_symlink(&target, st);
    }
    let has_root_or_prefix = target
        .components()
        .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir));
    if st.share.is_some() && has_root_or_prefix {
        return Err(invalid_input("refusing network symbolic link"));
    }
    if st.share.is_none() && target.is_absolute() {
        let (root, steps) = split_abs_steps(&target);
        st.cur = root;
        prepend_steps(&mut st.queue, steps);
        return Ok(());
    }
    #[cfg(windows)]
    if st.share.is_none() && target.has_root() {
        let (root, steps) = split_abs_steps(&st.cur.join(&target));
        st.cur = root;
        prepend_steps(&mut st.queue, steps);
        return Ok(());
    }
    #[cfg(windows)]
    if st.share.is_none() && has_root_or_prefix {
        return Err(invalid_input(
            "refusing unsafe drive-relative symbolic link",
        ));
    }
    let (_, steps) = split_abs_steps(&target);
    prepend_steps(&mut st.queue, steps);
    Ok(())
}

fn reject_network_path(path: &Path) -> io::Result<()> {
    if crate::crate_source::is_network_path(path) {
        return Err(invalid_input("refusing network path"));
    }
    Ok(())
}

fn init_abs_walk(abs: &Path, allow_same_share: bool) -> io::Result<WalkState> {
    if !crate::crate_source::is_network_path(abs) {
        let (cur, queue) = split_abs_steps(abs);
        return Ok(WalkState {
            cur,
            queue,
            depth: 0,
            hops: 0,
            leaf_is_symlink: false,
            share: None,
        });
    }
    if !allow_same_share {
        return Err(invalid_input("refusing network path"));
    }
    let Some((key, share_root, rest)) = crate::crate_source::parse_unc_share(abs) else {
        return Err(invalid_input("refusing network path"));
    };
    let queue = rest
        .into_iter()
        .map(|s| WalkStep::Normal(OsString::from(s)))
        .collect();
    Ok(WalkState {
        cur: share_root.clone(),
        queue,
        depth: 0,
        hops: 0,
        leaf_is_symlink: false,
        share: Some((key, share_root)),
    })
}

fn resolve_abs_dir_with(
    abs: &Path,
    allow_same_share: bool,
    walk_fs: &dyn WalkFs,
) -> io::Result<(PathBuf, bool)> {
    let mut st = init_abs_walk(abs, allow_same_share)?;
    while let Some(step) = st.queue.pop_front() {
        match step {
            WalkStep::Parent => {
                if st.share.is_some() {
                    let Some(prev) = st.depth.checked_sub(1) else {
                        return Err(invalid_input("refusing network symbolic link"));
                    };
                    st.depth = prev;
                }
                st.cur.pop();
            }
            WalkStep::Normal(seg) => {
                validate_normal_seg(&seg)?;
                let next = st.cur.join(&seg);
                if walk_fs.is_symlink(&next)? {
                    follow_symlink_step(&next, &mut st, walk_fs)?;
                } else {
                    st.cur = next;
                    st.depth += 1;
                }
            }
        }
    }
    Ok((st.cur, st.leaf_is_symlink))
}

fn resolve_abs_dir(abs: &Path, allow_same_share: bool) -> io::Result<(PathBuf, bool)> {
    resolve_abs_dir_with(abs, allow_same_share, &RealWalkFs)
}

pub(crate) fn resolve_dir_no_network(dir: &Path) -> io::Result<(PathBuf, bool)> {
    reject_network_path(dir)?;
    let abs = std::path::absolute(dir)?;
    resolve_abs_dir(&abs, false)
}

pub(crate) fn resolve_dir_allow_same_share(dir: &Path) -> io::Result<(PathBuf, bool)> {
    if crate::crate_source::is_network_path(dir) {
        return resolve_abs_dir(dir, true);
    }
    let abs = std::path::absolute(dir)?;
    resolve_abs_dir(&abs, true)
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

    pub(super) fn open_canon_dir(canon_root: &Path) -> io::Result<File> {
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
#[path = "safe_io_tests.rs"]
mod tests;
