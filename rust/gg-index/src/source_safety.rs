//! The path-safety checks of the source walk (`hasSafeGitMetadata`, `hasSafeChildGit`,
//! `hasSafeNestedGits`, `hasRealAncestors` in src/ingest/fs.ts and `walkSafeRealpath` in
//! src/util/safe-fs.ts): what `sources` checks before it follows a link or starts Git.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::program::unverbatim;

/// The most links followed on the way to the root, as `MAX_SYMLINK_HOPS` in
/// src/util/safe-fs.ts: the next link is a loop, as there.
const MAX_LINK_HOPS: usize = 16;

/// The largest `.git` file read for its `gitdir:` line.
const MAX_GIT_FILE_BYTES: u64 = 4096;

fn is_sep(b: u8) -> bool {
    matches!(b, b'/' | b'\\')
}

/// `isNetworkPath` (src/util/paths.ts): a UNC share, a `\\.\` or `\??\` device path, or an
/// `smb:`, `cifs:`, `nfs:` or non-local `file:` URL. A local `\\?\C:\` path is not one.
pub(crate) fn is_network_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let b = raw.trim().as_bytes();
    if b.len() >= 2 && is_sep(b[0]) && is_sep(b[1]) {
        let local_verbatim = matches!(
            b,
            [_, _, b'?', s, drive, b':', ..]
                if is_sep(*s) && drive.is_ascii_alphabetic() && b.get(6).is_none_or(|&c| is_sep(c))
        );
        return !local_verbatim;
    }
    if matches!(b, [s0, b'?', b'?', s3, ..] if is_sep(*s0) && is_sep(*s3)) {
        return true;
    }
    let starts = |p: &str| b.len() >= p.len() && b[..p.len()].eq_ignore_ascii_case(p.as_bytes());
    ["smb://", "cifs://", "nfs://"].into_iter().any(starts)
        || (starts("file://") && b.get(7).is_none_or(|&c| !is_sep(c)))
}

/// Whether Windows opens a path component as the name it is spelt with; always true
/// elsewhere. Win32 trims a trailing space or dot from the last component, so a check would
/// read another file than a longer path through that name reaches. It also opens a DOS
/// device name in any folder as the device, and a `:` names a stream of another file (Git
/// for Windows checks out none of these).
pub(crate) fn safe_component(name: &str) -> bool {
    !cfg!(windows) || !(name.ends_with([' ', '.']) || name.contains(':') || is_dos_device(name))
}

/// A reserved DOS device name, in any case, alone or before an extension or a stream (`:`),
/// trailing spaces dropped first: CON, PRN, AUX, NUL, COM1 to COM9 and LPT1 to LPT9, with
/// the superscript digits ¹, ² and ³ as digits too ('Naming Files, Paths, and Namespaces',
/// <https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file>).
fn is_dos_device(name: &str) -> bool {
    let stem = name
        .split(['.', ':'])
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    let up = stem.to_ascii_uppercase();
    let numbered = |p: &str| {
        let mut d = up.strip_prefix(p).unwrap_or("").chars();
        matches!(
            (d.next(), d.next()),
            (Some('1'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}'), None)
        )
    };
    // CONIN$ and CONOUT$ are not on Microsoft's reserved list; refused as a precaution.
    matches!(
        up.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT")
}

/// The `C:` of a Windows path, else empty.
fn drive_prefix(p: &Path) -> PathBuf {
    match p.components().next() {
        Some(c @ Component::Prefix(_)) => c.as_os_str().into(),
        _ => PathBuf::new(),
    }
}

/// `walkSafeRealpath` (src/util/safe-fs.ts), as a check: each link on the way to `abs` is read
/// hop by hop, and one whose target is a network path is refused before anything follows it. A
/// chain of more than [`MAX_LINK_HOPS`] links is a loop. Ok holds `None` when `abs` met no link,
/// else the walk's `leafOnly`: whether the links were only `abs` itself, or a chain ending there.
fn refuse_network_links(abs: &Path) -> Result<Option<bool>, String> {
    let pieces =
        |p: &Path| -> Vec<PathBuf> { p.components().map(|c| c.as_os_str().into()).collect() };
    let mut queue: VecDeque<PathBuf> = pieces(abs).into();
    let mut cur = PathBuf::new();
    let mut hops = 0;
    let mut leaf_only = false;
    while let Some(seg) = queue.pop_front() {
        match seg.components().next() {
            Some(Component::Normal(name)) if !safe_component(&name.to_string_lossy()) => {
                return Err(format!(
                    "refusing path component: {name:?} (Windows opens a name ending in a space or a dot, or a device name, as another file): {}",
                    abs.display()
                ));
            }
            Some(Component::Normal(_)) => {}
            Some(Component::ParentDir) => {
                cur.pop();
                continue;
            }
            Some(Component::CurDir) | None => continue,
            Some(_) => {
                cur.push(&seg);
                continue;
            }
        }
        let next = cur.join(&seg);
        let Ok(target) = fs::read_link(&next) else {
            cur = next;
            continue;
        };
        if hops == MAX_LINK_HOPS {
            return Err(format!("symbolic link loop: {}", abs.display()));
        }
        leaf_only = (hops == 0 || leaf_only) && queue.is_empty();
        hops += 1;
        if is_network_path(&target) {
            return Err(format!("refusing network symbolic link: {}", abs.display()));
        }
        if target.has_root() {
            // A target rooted without a drive stays on the link's own drive.
            cur = drive_prefix(&cur);
        }
        let rest = std::mem::take(&mut queue);
        queue = pieces(&target).into_iter().chain(rest).collect();
    }
    Ok((hops > 0).then_some(leaf_only))
}

/// `canonicalWalkRoot`: a root reached through a link is replaced by its real path, so Git
/// and the `.git` checks see the folder Git works in. A root that is only a link to a
/// file stays as given.
pub(crate) fn canonical_walk_root(abs: &Path) -> Result<PathBuf, String> {
    let Some(leaf_only) = refuse_network_links(abs)? else {
        return Ok(abs.to_path_buf());
    };
    let broken = |_| format!("broken symbolic link: {}", abs.display());
    let real = unverbatim(&fs::canonicalize(abs).map_err(broken)?);
    let is_dir = fs::metadata(&real).map_err(broken)?.is_dir();
    Ok(if is_dir || !leaf_only {
        real
    } else {
        abs.to_path_buf()
    })
}

/// The `.git` at `dot`: None when absent, else whether Git may be started on it. A real folder
/// may; a link may not, nor anything unreadable; a file may when its `gitdir:` line names no
/// network path, directly or through a link on the way.
fn dot_git_safe(dot: &Path) -> Option<bool> {
    let meta = match fs::symlink_metadata(dot) {
        Ok(m) => m,
        Err(e) => return (e.kind() != io::ErrorKind::NotFound).then_some(false),
    };
    if meta.is_dir() {
        return Some(true);
    }
    let text = (meta.is_file() && meta.len() <= MAX_GIT_FILE_BYTES)
        .then(|| fs::read_to_string(dot).ok())
        .flatten();
    Some(text.is_some_and(|t| {
        t.trim_end().strip_prefix("gitdir:").is_some_and(|p| {
            let target = p.trim();
            !is_network_path(Path::new(target))
                && refuse_network_links(&dot.with_file_name(target)).is_ok()
        })
    }))
}

/// `hasSafeGitMetadata`, in part: the `.git` nearest the root, walking up, is safe to start
/// Git on, and so is every `.git` below the root. Without that, Git is not started and the
/// file system is walked.
pub(crate) fn safe_git_context(root: &Path) -> bool {
    root.ancestors()
        .find_map(|dir| dot_git_safe(&dir.join(".git")))
        .unwrap_or(false)
        && safe_nested_gits(root, MAX_NESTED_GIT_SCAN_DIRS)
}

/// `hasSafeChildGit`, in part: a real folder whose own `.git` is safe to start Git on.
pub(crate) fn safe_child_git(abs: &Path) -> bool {
    fs::symlink_metadata(abs).is_ok_and(|m| m.is_dir())
        && dot_git_safe(&abs.join(".git")) == Some(true)
}

/// `MAX_NESTED_GIT_SCAN_DIRS`: folders `safe_nested_gits` reads before it fails closed.
const MAX_NESTED_GIT_SCAN_DIRS: usize = 100_000;

/// `hasSafeNestedGits`: every folder below `root` holding a `.git` passes `safe_child_git`, as
/// Git's `--others` scan reads the metadata such a `.git` names before any child check. A
/// folder this process is denied hides nothing from Git either; any other error, a name that
/// does not decode (it would be joined as U+FFFD, another path than Git opens) or more than
/// `max_dirs` folders fails closed.
fn safe_nested_gits(root: &Path, max_dirs: usize) -> bool {
    let mut pending = vec![root.to_path_buf()];
    let mut scanned = 0;
    while let Some(dir) = pending.pop() {
        if scanned == max_dirs {
            return false;
        }
        scanned += 1;
        match nested_dir_safe(root, &dir, &mut pending) {
            Ok(true) => {}
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {}
            _ => return false,
        }
    }
    true
}

/// One folder of `safe_nested_gits`: false on an unsafe `.git` or a name that does not
/// decode; its subfolders other than `.git` are queued.
fn nested_dir_safe(root: &Path, dir: &Path, pending: &mut Vec<PathBuf>) -> io::Result<bool> {
    match fs::symlink_metadata(dir.join(".git")) {
        Ok(_) if dir != root && !safe_child_git(dir) => return Ok(false),
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.contains('\u{FFFD}') {
            return Ok(false);
        }
        if name != ".git" && entry.file_type()?.is_dir() {
            // Only a folder is opened by its name here. A file named `nul` or `aux.ts` is
            // not, and Git's listing of it is refused by `listed_segments`.
            if !safe_component(&name) {
                return Ok(false);
            }
            pending.push(entry.path());
        }
    }
    Ok(true)
}

/// The `/` segments of a path Git lists, the only split `real_ancestors` checks and `join`
/// pushes, or None when the path is refused, before anything is read.
///
/// Refused everywhere, as `hasRealAncestors` refuses them: an empty path, a NUL, a rooted or
/// network path, and a `..` or drive (`C:`) segment. Refused on Windows, where Git for Windows
/// never checks out such a name: a `\`, which Windows (and `path.resolve`) reads as a separator, so a
/// segment holding one can be rooted, a UNC share or a device path that replaces the root
/// when pushed; an empty or `.` segment, which Windows collapses so that the path no
/// longer has the segments checked; and a segment `safe_component` refuses. Elsewhere `\`
/// is a name character and empty and `.` segments are dropped, as `path.resolve` drops
/// them.
pub(crate) fn listed_segments(rel: &str) -> Option<Vec<&str>> {
    let listed = Path::new(rel);
    let drive = |s: &str| matches!(s.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic());
    let collapsed = |s: &str| s.is_empty() || s == ".";
    if rel.contains('\0')
        || (cfg!(windows) && rel.contains('\\'))
        || listed.has_root()
        || is_network_path(listed)
    {
        return None;
    }
    let mut segs = Vec::new();
    for s in rel.split('/') {
        if s == ".." || drive(s) || (cfg!(windows) && (collapsed(s) || !safe_component(s))) {
            return None;
        }
        if !collapsed(s) {
            segs.push(s);
        }
    }
    (!segs.is_empty()).then_some(segs)
}

/// `hasRealAncestors`: each folder between the root and a listed file (`listed_segments`) is
/// a real folder, not a link, so a tracked path is never opened through a link the tree
/// gained later.
pub(crate) fn real_ancestors(
    root: &Path,
    segs: &[&str],
    seen: &mut HashMap<PathBuf, bool>,
) -> bool {
    let mut cur = root.to_path_buf();
    segs[..segs.len().saturating_sub(1)].iter().all(|seg| {
        cur.push(seg);
        *seen
            .entry(cur.clone())
            .or_insert_with(|| fs::symlink_metadata(&cur).is_ok_and(|m| m.is_dir()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_paths_are_told_from_local_ones() {
        for p in [
            "//server/share",
            r"\\server\share",
            r"\/server\share",
            r"\\.\pipe\x",
            r"\??\UNC\server\share",
            r"\??\C:\x",
            r"\\?\UNC\server\share",
            r"\\?\GLOBALROOT\Device\Mup\server\share",
            r"/\server/share",
            r"\/?/UNC/server/share",
            " \t\\\\server\\share",
            "\n//server/share",
            "SMB://server/share",
            "cifs://server/share",
            "nfs://server/export",
            "file://server/share",
        ] {
            assert!(is_network_path(Path::new(p)), "{p}");
        }
        for p in [
            r"\\?\C:\repo",
            r"\\?\C:",
            "file:///tmp/x",
            "/tmp/x",
            "C:/repo",
            "rel/x",
        ] {
            assert!(!is_network_path(Path::new(p)), "{p}");
        }
    }

    #[test]
    fn a_git_file_naming_a_network_gitdir_is_unsafe() {
        let dir = std::env::temp_dir().join(format!("gg-index-dotgit-{}", std::process::id()));
        drop(fs::remove_dir_all(&dir));
        let child = dir.join("child");
        fs::create_dir_all(&child).expect("mkdir");
        let dot = child.join(".git");
        assert_eq!(dot_git_safe(&dot), None);
        assert!(!safe_child_git(&child));
        assert!(!safe_child_git(&dir.join("absent")));
        fs::write(&dot, "gitdir: ../modules/child\n").expect("write");
        assert_eq!(dot_git_safe(&dot), Some(true));
        assert!(safe_child_git(&child));
        for pointer in [
            "gitdir: //server/share/x\n",
            "gitdir: \\\\server\\share\\x",
            "x",
        ] {
            fs::write(&dot, pointer).expect("write");
            assert_eq!(dot_git_safe(&dot), Some(false), "{pointer}");
            assert!(!safe_git_context(&child), "{pointer}");
        }
        fs::write(&dot, vec![b'x'; MAX_GIT_FILE_BYTES as usize + 1]).expect("write");
        assert_eq!(dot_git_safe(&dot), Some(false));
        fs::remove_file(&dot).expect("rm");
        fs::create_dir(&dot).expect("mkdir .git");
        assert!(!safe_git_context(&child.join("deeper")), "a missing root");
        fs::create_dir(child.join("deeper")).expect("mkdir");
        assert!(safe_git_context(&child.join("deeper")));
        fs::remove_dir_all(&dir).expect("clean up");
    }

    #[test]
    fn every_git_below_the_root_is_checked_and_the_scan_fails_closed() {
        let dir = std::env::temp_dir().join(format!("gg-index-nested-{}", std::process::id()));
        drop(fs::remove_dir_all(&dir));
        let child = dir.join("a/child");
        fs::create_dir_all(child.join(".git")).expect("mkdir");
        fs::write(dir.join("f"), "x").expect("write");
        let all = MAX_NESTED_GIT_SCAN_DIRS;
        assert!(safe_nested_gits(&dir, all));
        assert!(!safe_nested_gits(&dir, 1), "over the folder bound");
        assert!(!safe_nested_gits(&dir.join("f"), all), "not a folder");
        assert!(!safe_nested_gits(&dir.join("absent"), all), "absent");
        fs::remove_dir(child.join(".git")).expect("rm");
        fs::write(child.join(".git"), "gitdir: //server/share/x\n").expect("write");
        assert!(
            !safe_nested_gits(&dir, all),
            "network gitdir below the root"
        );
        assert!(safe_nested_gits(&child, all), "the root's own .git");
        fs::remove_file(child.join(".git")).expect("rm");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.join("locked");
            fs::create_dir_all(locked.join("inner")).expect("mkdir");
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod");
            let safe = safe_nested_gits(&dir, all);
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).expect("chmod");
            assert!(safe, "a denied folder hides nothing from Git");
        }
        fs::create_dir(dir.join("d\u{fffd}")).expect("mkdir");
        assert!(!safe_nested_gits(&dir, all), "a name that did not decode");
        fs::remove_dir_all(&dir).expect("clean up");
    }

    /// A file the scan never opens does not keep Git from starting, as in TypeScript; a
    /// folder Windows would open by another name still does.
    #[cfg(windows)]
    #[test]
    fn only_a_folder_windows_would_misread_stops_the_scan() {
        let dir = temp_root("gg-index-scan-names");
        let verbatim = |rel: &str| PathBuf::from(format!(r"\\?\{}", dir.join(rel).display()));
        for name in [r"a\nul", r"a\aux.ts", r"a\s.ts "] {
            fs::write(verbatim(name), "x").expect("write");
        }
        assert!(safe_nested_gits(&dir, MAX_NESTED_GIT_SCAN_DIRS), "files");
        fs::create_dir(verbatim(r"a\d ")).expect("mkdir");
        assert!(
            !safe_nested_gits(&dir, MAX_NESTED_GIT_SCAN_DIRS),
            "a folder"
        );
        fs::remove_dir_all(&dir).expect("clean up");
    }

    /// Whether a Git-listed path is used: split, then its folders checked.
    fn listed(root: &Path, rel: &str, seen: &mut HashMap<PathBuf, bool>) -> bool {
        listed_segments(rel).is_some_and(|segs| real_ancestors(root, &segs, seen))
    }

    /// A real temporary root holding a folder `a`.
    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        drop(fs::remove_dir_all(&dir));
        fs::create_dir_all(dir.join("a")).expect("mkdir");
        dir
    }

    #[test]
    fn an_empty_or_climbing_listed_path_is_refused() {
        let root = temp_root("gg-index-ancestors");
        let mut seen = HashMap::new();
        for bad in [
            "",
            "./",
            "..",
            "a/..",
            "a/../b.ts",
            "a/b/..",
            "/a/b.ts",
            "//server/share/x.ts",
            r"\\server\share\x.ts",
            "C:x/y.ts",
            "a/C:/y.ts",
            "a/b\0.ts",
        ] {
            assert!(!listed(&root, bad, &mut seen), "{bad:?}");
        }
        for good in ["b.ts", "a/b.ts"] {
            assert!(listed(&root, good, &mut seen), "{good:?}");
        }
        for dotted in ["./b.ts", "a/./b.ts", "a//b.ts"] {
            assert_eq!(listed(&root, dotted, &mut seen), cfg!(unix), "{dotted:?}");
        }
        assert!(real_ancestors(&root, &[], &mut seen), "nothing to check");
        fs::remove_dir_all(&root).expect("clean up");
    }

    /// Windows spells a separator `\` too, so a listed path climbs, names a drive or reaches a
    /// link through it; a junction needs no right to make.
    #[cfg(windows)]
    #[test]
    fn backslash_and_drive_spellings_are_refused_on_windows() {
        let root = temp_root("gg-index-ancestors-win");
        let outside = root.join("outside");
        fs::create_dir(&outside).expect("mkdir");
        junction(&root.join("d"), &outside);
        let mut seen = HashMap::new();
        for bad in [
            r"d\x.ts",
            r"..\x.ts",
            r"a\..\x.ts",
            r"C:\x.ts",
            r"\x.ts",
            r"a\C:\x.ts",
        ] {
            assert!(!listed(&root, bad, &mut seen), "{bad:?}");
        }
        assert!(!listed(&root, "d/x.ts", &mut seen), "forward slashes too");
        assert!(
            !listed(&root, r"a\b.ts", &mut seen),
            "Git never writes a backslash"
        );
        fs::remove_dir_all(&root).expect("clean up");
    }

    /// Windows trims a trailing space or dot from the last name of a path, so `read_link` on
    /// `d ` reads `d`, whilst a longer path still passes through the link `d `.
    #[cfg(windows)]
    #[test]
    fn a_name_windows_would_trim_is_refused_before_it_is_read() {
        let dir = temp_root("gg-index-trim-win");
        let link = PathBuf::from(format!(r"\\?\{}", dir.join("d ").display()));
        std::os::windows::fs::symlink_dir(dir.join("a"), &link).expect("link");
        let got = refuse_network_links(&dir.join("d ").join("sub"));
        fs::remove_dir(&link).expect("rm link");
        fs::remove_dir_all(&dir).expect("clean up");
        let err = got.expect_err("trailing space");
        assert!(err.starts_with("refusing path component: "), "{err}");
    }

    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) {
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("cmd");
        assert!(made.status.success(), "mklink /J failed");
    }

    /// The hop bound: a chain of 16 links is followed, the 17th is a loop, and on Windows a
    /// network link past the bound is not followed whatever the target.
    #[cfg(windows)]
    #[test]
    fn network_links_past_the_hop_bound_are_not_followed() {
        let dir = temp_root("gg-index-hops-win");
        std::os::windows::fs::symlink_dir(r"\\server\share\x", dir.join("net")).expect("link");
        let mut prev = dir.join("net");
        for i in 1..=40 {
            let link = dir.join(format!("j{i}"));
            junction(&link, &prev);
            prev = link;
        }
        let err = refuse_network_links(&dir.join("j15")).expect_err("network");
        assert!(err.starts_with("refusing network symbolic link: "), "{err}");
        let err = refuse_network_links(&dir.join("j40")).expect_err("past the bound");
        assert!(err.starts_with("symbolic link loop: "), "{err}");
        fs::remove_dir_all(&dir).expect("clean up");
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed_hop_by_hop_and_network_targets_refused() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("gg-index-hops-{}", std::process::id()));
        drop(fs::remove_dir_all(&dir));
        fs::create_dir_all(dir.join("real")).expect("mkdir");
        symlink(dir.join("real"), dir.join("abs")).expect("link");
        symlink("./x/../abs", dir.join("rel")).expect("link");
        symlink("loop", dir.join("loop")).expect("link");
        symlink("smb://server/share", dir.join("net")).expect("link");
        symlink(dir.join("net"), dir.join("to-net")).expect("link");
        assert_eq!(refuse_network_links(&dir.join("rel/more")), Ok(Some(false)));
        assert_eq!(refuse_network_links(&dir.join("real")), Ok(None));
        assert_eq!(refuse_network_links(&dir.join("abs")), Ok(Some(true)));
        let err = refuse_network_links(&dir.join("loop")).expect_err("loop");
        assert!(err.starts_with("symbolic link loop: "), "{err}");
        // The TypeScript follows 16 links on the way and refuses the 17th.
        fs::create_dir(dir.join("hop0")).expect("mkdir");
        for i in 1..=17 {
            let prev = dir.join(format!("hop{}", i - 1));
            symlink(prev, dir.join(format!("hop{i}"))).expect("link");
        }
        assert_eq!(refuse_network_links(&dir.join("hop16")), Ok(Some(true)));
        let err = refuse_network_links(&dir.join("hop17")).expect_err("17 links");
        assert!(err.starts_with("symbolic link loop: "), "{err}");
        let err = refuse_network_links(&dir.join("to-net/repo")).expect_err("network");
        assert!(err.starts_with("refusing network symbolic link: "), "{err}");
        let dot = dir.join("real/.git");
        symlink(dir.join("real"), &dot).expect("link");
        assert_eq!(dot_git_safe(&dot), Some(false));
        fs::remove_dir_all(&dir).expect("clean up");
    }
}
