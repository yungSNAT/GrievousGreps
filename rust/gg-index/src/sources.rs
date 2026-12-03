//! The file set a graph build parses and its stat metadata: `walkDir` and
//! `canonicalWalkRoot` (src/ingest/fs.ts) and `listSourceFiles` and `listSourceStats`
//! (src/graph/source-files.ts).
//!
//! Safety properties, each with a test in `tests/sources.rs`:
//! - Containment: every path listed is under the root; a path Git or the walk yields
//!   outside it is dropped, and the output directory is left out whether `--out-dir`
//!   spells it through a linked root or through the target's real path (stricter than
//!   TypeScript, which compares only lexically).
//! - Links: only the root itself is unwrapped when it is a link to a folder; inside the
//!   tree a link is never followed (Git's entries are `lstat`ed, the walk takes only real
//!   files and folders), and a tracked path under a folder that is now a link is left out.
//! - Network paths: a link on the way to the root whose target, at any hop, is a UNC share,
//!   a device path or a network URL is refused before it is followed. Git is started only
//!   on a `.git` that is a real folder or a file whose `gitdir:` names no network path, and
//!   only when every `.git` below the root passes the same check (a scan of at most 100,000
//!   folders that fails closed); a followed child must pass it too. Not yet ported from
//!   TypeScript: the scan of Git's own metadata (config keys, `[include]`, `commondir`,
//!   alternates) and Git's sanitised environment.
//! - Bounded reads: no source file is opened; size comes from metadata, and files over
//!   1,000,000 bytes are left out. A `.git` file is read only up to 4,096 bytes. Git's listing is read to 64 MiB at most, past which Git is
//!   stopped and the walk falls back to the file system, as Node's `maxBuffer` makes it.
//! - Unreadable folders: outside Git a folder that cannot be listed fails the command with
//!   its path, as `readdirSync` throws in TypeScript.
//! - Names that are not UTF-8: Node decodes Git's listing and each folder entry lossily
//!   (U+FFFD) and uses that spelling as the path, and so does the port. Such a file is
//!   dropped unless a sibling bears its lossy spelling, which is then listed again; such a
//!   folder fails the walk with its lossy path unless a sibling folder bears that spelling.
//!   Below a Git root any name containing U+FFFD keeps Git from starting, so the file system
//!   is walked, as `hasSafeNestedGits` makes TypeScript walk it.
//!
//! Known Windows gaps (deferred to the Windows pass; CI parity tests Linux source
//! discovery against TypeScript; `program.rs` handles `node_modules/.bin` case folding):
//! - Reparse points: both `DirEntry::file_type` (file-system walk) and
//!   `fs::symlink_metadata` (`small_file` on Git's listing and `canonical_walk_root`) treat
//!   only name-surrogate reparse tags as links, so non-link reparse points (execution
//!   aliases, cloud-file placeholders, deduplicated files) are not treated as links where
//!   Node/libuv marks every `FILE_ATTRIBUTE_REPARSE_POINT` entry a link.
//! - Verbatim-path dots: `resolve` keeps `.` segments inside a `\\?\` verbatim path.
//! - `ELOOP` mapping: `is_loop` is always `false` off Unix, whereas libuv maps
//!   `ERROR_CANT_RESOLVE_FILENAME` (1921) to `ELOOP`, so a looping root link reports
//!   `broken symbolic link` rather than `symbolic link loop`.
//! - Unpaired surrogates: `to_string_lossy` emits 1 U+FFFD where Node's WTF-8 decoding
//!   emits 3.
//! - Program lookup (`program.rs`): Windows PATH trimming and quoted `;` splitting, and
//!   empty `HOME` / `USERPROFILE` handling.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use crate::deploy::deploy_format_of;
use crate::json::js_number;
use crate::program::{find_program, fold, real, unverbatim};
use crate::source_files::parser_claims;

/// `SKIP_DIRS`: dependency and build output, never source.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "_build",
    "out",
    "target",
    "vendor",
    "coverage",
    "__pycache__",
    "venv",
];

/// `DOT_SKIP_DIRS`: dot folders of tools' caches and state.
const DOT_SKIP_DIRS: &[&str] = &[
    ".git",
    ".graft",
    ".trail",
    ".venv",
    ".tox",
    ".nox",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".yarn",
    ".pnpm-store",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".gradle",
    ".dart_tool",
    ".pub-cache",
    ".bundle",
    ".ipynb_checkpoints",
    ".terraform",
];

/// `NEVER_INCLUDE_DIRS`: names `--include-dir` never un-skips.
const NEVER_INCLUDE_DIRS: &[&str] = &[".git", ".trail", ".graft"];

/// `MAX_FILE_BYTES`.
pub const MAX_FILE_BYTES: u64 = 1_000_000;

/// Node's `maxBuffer` for the `git ls-files` call.
pub const MAX_GIT_OUTPUT: usize = 64 << 20;

/// What `walkDir` and `listSourceStats` take besides the root and output directory.
#[derive(Default)]
pub struct Options {
    pub includes: Vec<String>,
    pub follow_submodules: bool,
    pub follow_nested_repos: bool,
    pub only_dirs: Vec<String>,
    pub extensions: Vec<String>,
}

/// One `SourceStat` as the parity harness prints it: `[rel, size, mtimeMs]`.
pub struct SourceStat {
    pub rel: String,
    pub size: u64,
    pub mtime_ms: f64,
}

/// `shouldSkipDir`.
fn should_skip_dir(name: &str, includes: &HashSet<&str>) -> bool {
    if NEVER_INCLUDE_DIRS.contains(&name) {
        return true;
    }
    if includes.contains(name) {
        return false;
    }
    name.starts_with('.') || SKIP_DIRS.contains(&name)
}

/// `skippedPath`: a path Git lists (either separator).
fn skipped_path(path: &str, includes: &HashSet<&str>) -> bool {
    let mut segments: Vec<&str> = path.split(['/', '\\']).collect();
    let last = segments.pop().unwrap_or("");
    should_skip_dir(last, includes)
        || segments.iter().any(|s| {
            if s.starts_with('.') {
                DOT_SKIP_DIRS.contains(s)
                    && (NEVER_INCLUDE_DIRS.contains(s) || !includes.contains(s))
            } else {
                should_skip_dir(s, includes)
            }
        })
}

/// `path.resolve`: absolute against the current folder, `.` and `..` removed lexically
/// (`components` already drops each `.` of an absolute path).
pub fn resolve(path: &Path) -> Result<PathBuf, String> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("current folder: {e}"))?
            .join(path)
    };
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    Ok(out)
}

/// The most links followed on the way to the root, as `MAX_SYMLINK_HOPS` in
/// src/util/safe-fs.ts; past it the walk stops checking and the real path reports the loop.
const MAX_LINK_HOPS: usize = 40;

/// The largest `.git` file read for its `gitdir:` line.
const MAX_GIT_FILE_BYTES: u64 = 4096;

fn is_sep(b: u8) -> bool {
    matches!(b, b'/' | b'\\')
}

/// `isNetworkPath` (src/util/paths.ts): a UNC share, a `\\.\` or `\??\` device path, or an
/// `smb:`, `cifs:`, `nfs:` or non-local `file:` URL. A local `\\?\C:\` path is not one.
fn is_network_path(path: &Path) -> bool {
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

/// `walkSafeRealpath` (src/util/safe-fs.ts), as a check: each link on the way to `abs` is read
/// hop by hop, and one whose target is a network path is refused before anything follows it.
fn refuse_network_links(abs: &Path) -> Result<(), String> {
    let pieces =
        |p: &Path| -> Vec<PathBuf> { p.components().map(|c| c.as_os_str().into()).collect() };
    let mut queue: VecDeque<PathBuf> = pieces(abs).into();
    let mut cur = PathBuf::new();
    let mut hops = 0;
    while let Some(seg) = queue.pop_front() {
        match seg.components().next() {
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
        hops += 1;
        if hops > MAX_LINK_HOPS {
            return Ok(());
        }
        if is_network_path(&target) {
            return Err(format!("refusing network symbolic link: {}", abs.display()));
        }
        if target.has_root() {
            cur = PathBuf::new();
        }
        let rest = std::mem::take(&mut queue);
        queue = pieces(&target).into_iter().chain(rest).collect();
    }
    Ok(())
}

/// The `.git` at `dot`: None when absent, else whether Git may be started on it. A real folder
/// may; a link may not, nor anything unreadable; a file may when its `gitdir:` line names no
/// network path.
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
        t.trim_end()
            .strip_prefix("gitdir:")
            .is_some_and(|p| !is_network_path(Path::new(p.trim())))
    }))
}

/// `hasSafeGitMetadata`, in part: the `.git` nearest the root, walking up, is safe to start
/// Git on, and so is every `.git` below the root. Without that, Git is not started and the
/// file system is walked.
fn safe_git_context(root: &Path) -> bool {
    root.ancestors()
        .find_map(|dir| dot_git_safe(&dir.join(".git")))
        .unwrap_or(false)
        && safe_nested_gits(root, MAX_NESTED_GIT_SCAN_DIRS)
}

/// `hasSafeChildGit`, in part: a real folder whose own `.git` is safe to start Git on.
fn safe_child_git(abs: &Path) -> bool {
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
        let name = entry.file_name();
        if name.to_string_lossy().contains('\u{FFFD}') {
            return Ok(false);
        }
        if name != ".git" && entry.file_type()?.is_dir() {
            pending.push(entry.path());
        }
    }
    Ok(true)
}

/// `hasRealAncestors`: each folder between the root and a listed file is a real folder, not a
/// link, so a tracked path is never opened through a link the tree gained later.
fn real_ancestors(root: &Path, rel: &str, seen: &mut HashMap<PathBuf, bool>) -> bool {
    let mut segs: Vec<&str> = rel
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segs.pop().is_none() || segs.contains(&"..") {
        return false;
    }
    let mut cur = root.to_path_buf();
    segs.into_iter().all(|seg| {
        cur.push(seg);
        *seen
            .entry(cur.clone())
            .or_insert_with(|| fs::symlink_metadata(&cur).is_ok_and(|m| m.is_dir()))
    })
}

/// `canonicalWalkRoot`: a link to a folder as the root is unwrapped once.
fn canonical_walk_root(abs: &Path) -> Result<PathBuf, String> {
    refuse_network_links(abs)?;
    match fs::symlink_metadata(abs) {
        Ok(m) if m.file_type().is_symlink() => {}
        _ => return Ok(abs.to_path_buf()),
    }
    let real = fs::canonicalize(abs).map_err(|e| {
        if is_loop(&e) {
            format!("symbolic link loop: {}", abs.display())
        } else {
            format!("broken symbolic link: {}", abs.display())
        }
    })?;
    let real = unverbatim(&real);
    let broken = |_| format!("broken symbolic link: {}", abs.display());
    let is_dir = fs::metadata(&real).map_err(broken)?.is_dir();
    Ok(if is_dir { real } else { abs.to_path_buf() })
}

#[cfg(unix)]
fn is_loop(e: &std::io::Error) -> bool {
    e.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error())
}

#[cfg(not(unix))]
fn is_loop(_: &std::io::Error) -> bool {
    false
}

/// `walkDir`: absolute paths of the repository's files, on the root as given.
pub fn walk_dir(dir: &Path, opts: &Options) -> Result<Vec<PathBuf>, String> {
    let requested = resolve(dir)?;
    let root = canonical_walk_root(&requested)?;
    let includes: HashSet<&str> = opts.includes.iter().map(String::as_str).collect();
    let git = safe_git_context(&root).then(|| Git::find(&root)).flatten();
    let files = match git {
        Some(git) => git.visible_files(&root, &includes, opts)?,
        None => None,
    };
    let files = match files {
        Some(f) => f,
        None => walk_filesystem(&root, &includes)?,
    };
    if requested == root {
        return Ok(files);
    }
    // Remap onto the root as given, so relative paths do not escape through the real path.
    Ok(files
        .into_iter()
        .filter_map(|abs| {
            let rel = abs.strip_prefix(&root).ok()?;
            (!rel.as_os_str().is_empty()).then(|| requested.join(rel))
        })
        .collect())
}

struct Git(PathBuf);

impl Git {
    /// Git is found once, passing over the top root. TypeScript looks it up again for each
    /// followed child, passing over only that child, so a PATH folder inside the top tree
    /// but outside the child would run there; the port never starts it.
    fn find(root: &Path) -> Option<Self> {
        find_program("git", &[root]).map(Git)
    }

    /// `git <args>` in `root`; None when it cannot start, fails, or writes over the bound.
    fn list(&self, root: &Path, args: &[&str]) -> Option<Vec<u8>> {
        let mut cmd = Command::new(&self.0);
        cmd.args(args)
            .current_dir(root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW, Node's windowsHide
        }
        let mut child = cmd.spawn().ok()?;
        let mut out = Vec::new();
        let read = child
            .stdout
            .take()?
            .take(MAX_GIT_OUTPUT as u64 + 1)
            .read_to_end(&mut out);
        if read.is_err() || out.len() > MAX_GIT_OUTPUT {
            drop(child.kill());
            drop(child.wait());
            return None;
        }
        child.wait().ok()?.success().then_some(out)
    }

    /// `gitVisibleFiles`: None when Git does not list this root.
    fn visible_files(
        &self,
        root: &Path,
        includes: &HashSet<&str>,
        opts: &Options,
    ) -> Result<Option<Vec<PathBuf>>, String> {
        if !opts.follow_submodules && !opts.follow_nested_repos {
            return Ok(self.shallow(root, includes));
        }
        let mut active = HashSet::new();
        self.recursive(root, root, includes, opts, &mut active)
    }

    fn shallow(&self, root: &Path, includes: &HashSet<&str>) -> Option<Vec<PathBuf>> {
        let out = self.list(
            root,
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
            ],
        )?;
        let mut seen = HashMap::new();
        Some(
            records(&String::from_utf8_lossy(&out))
                .filter(|rel| !skipped_path(rel, includes) && real_ancestors(root, rel, &mut seen))
                .map(|rel| join(root, rel))
                .filter(|abs| small_file(abs))
                .collect(),
        )
    }

    fn recursive(
        &self,
        root: &Path,
        top: &Path,
        includes: &HashSet<&str>,
        opts: &Options,
        active: &mut HashSet<String>,
    ) -> Result<Option<Vec<PathBuf>>, String> {
        let key = fold(root);
        if active.contains(&key) {
            return Ok(Some(Vec::new()));
        }
        active.insert(key.clone());
        let args = [
            "ls-files",
            "-t",
            "--stage",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
        ];
        let Some(out) = self.list(root, &args) else {
            active.remove(&key);
            return Ok(None);
        };
        let out = String::from_utf8_lossy(&out);
        let mut files = Vec::new();
        let mut seen = HashMap::new();
        for (rel, gitlink, nested) in stage_records(&out) {
            let abs = join(root, rel);
            let from_top = abs.strip_prefix(top).unwrap_or(&abs).to_string_lossy();
            if skipped_path(&from_top, includes) || !real_ancestors(root, rel, &mut seen) {
                continue;
            }
            if (gitlink && opts.follow_submodules) || (nested && opts.follow_nested_repos) {
                if !safe_child_git(&abs) {
                    continue;
                }
                let child = match self.recursive(&abs, top, includes, opts, active)? {
                    Some(f) => f,
                    None => walk_filesystem(&abs, includes)?,
                };
                files.extend(child);
                continue;
            }
            if small_file(&abs) {
                files.push(abs);
            }
        }
        active.remove(&key);
        // A Set sorted by UTF-16 code units, as JavaScript's default sort orders strings.
        let mut keyed: Vec<(Vec<u16>, PathBuf)> = files
            .into_iter()
            .map(|p| (p.to_string_lossy().encode_utf16().collect(), p))
            .collect();
        keyed.sort_by(|a, b| a.0.cmp(&b.0));
        keyed.dedup_by(|a, b| a.0 == b.0);
        Ok(Some(keyed.into_iter().map(|(_, p)| p).collect()))
    }
}

/// `git ls-files -t --stage` records as `(path, gitlink, nested repository)`. A path has
/// several stage records during a merge: they collapse, in first-seen order.
fn stage_records(out: &str) -> Vec<(&str, bool, bool)> {
    let mut order: Vec<(&str, bool, bool)> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for record in records(out) {
        let Some((tag, body)) = record.split_at_checked(2).filter(|(t, _)| t.ends_with(' ')) else {
            continue;
        };
        let (rel, gitlink, nested) = if tag == "? " {
            body.strip_suffix('/')
                .map_or((body, false, false), |r| (r, false, true))
        } else {
            let Some((head, rel)) = body.split_once('\t') else {
                continue;
            };
            (rel, head.starts_with("160000 "), false)
        };
        if rel.is_empty() {
            continue;
        }
        let i = *at.entry(rel).or_insert_with(|| {
            order.push((rel, false, false));
            order.len() - 1
        });
        order[i].1 |= gitlink;
        order[i].2 |= nested;
    }
    order
}

/// NUL-separated records of Git's output, decoded lossily first as Node decodes it (no
/// invalid sequence spans a NUL, so this is the same as decoding each record).
fn records(out: &str) -> impl Iterator<Item = &str> {
    out.split('\0').filter(|r| !r.is_empty())
}

/// `resolve(root, rel)` for a Git-relative path.
fn join(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    out
}

/// A regular file (not a link) of at most [`MAX_FILE_BYTES`].
fn small_file(abs: &Path) -> bool {
    fs::symlink_metadata(abs).is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE_BYTES)
}

/// `walkFilesystem`: depth first, each folder in Node's `readdirSync` order (byte order on
/// POSIX, where libuv sorts; the system's order on Windows).
fn walk_filesystem(dir: &Path, includes: &HashSet<&str>) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), list_dir(dir)?.into_iter())];
    while let Some((at, entries)) = stack.last_mut() {
        let Some((name, kind)) = entries.next() else {
            stack.pop();
            continue;
        };
        // Node's lossy spelling of the name is the path it then lists or stats.
        let n = name.to_string_lossy();
        let full = at.join(&*n);
        if kind.is_dir() {
            if !should_skip_dir(&n, includes) {
                let next = list_dir(&full)?;
                stack.push((full, next.into_iter()));
            }
        } else if kind.is_file()
            && !n.starts_with('.')
            && fs::metadata(&full).is_ok_and(|m| m.len() <= MAX_FILE_BYTES)
        {
            out.push(full);
        }
    }
    Ok(out)
}

fn list_dir(dir: &Path) -> Result<Vec<(std::ffi::OsString, fs::FileType)>, String> {
    let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
    let mut v = Vec::new();
    for entry in fs::read_dir(dir).map_err(fail)? {
        let entry = entry.map_err(fail)?;
        v.push((entry.file_name(), entry.file_type().map_err(fail)?));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        v.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    }
    Ok(v)
}

/// JavaScript's `String.prototype.trim` set: WhiteSpace (TAB, VT, FF, U+FEFF, Zs) and the
/// line terminators, which is Unicode White_Space without NEL (U+0085, a control) plus U+FEFF.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `normExt`.
fn norm_ext(e: &str) -> String {
    let t = js_trim(e).to_lowercase();
    if t.starts_with('.') {
        t
    } else {
        format!(".{t}")
    }
}

/// Node's `path.extname` of a file name.
fn extname(base: &str) -> &str {
    let Some(dot) = base.rfind('.') else {
        return "";
    };
    let before = &base[..dot];
    if before.is_empty() || (base == "..") {
        return "";
    }
    &base[dot..]
}

/// `listSourceStats(root, outDir, walkDir(root, ...), onlyDirs, extensions)`.
pub fn list_source_stats(
    root: &Path,
    out_dir: &Path,
    opts: &Options,
) -> Result<Vec<SourceStat>, String> {
    let files = walk_dir(root, opts)?;
    let requested = resolve(root)?;
    let canonical = canonical_walk_root(&requested)?;
    let real_root = real(&canonical);
    let canon_root = real_root.as_deref().unwrap_or(&canonical);
    let selected: Option<HashSet<String>> = (!opts.extensions.is_empty())
        .then(|| opts.extensions.iter().map(|e| norm_ext(e)).collect());
    let abs_out = resolve(out_dir)?;
    let canon_out = match abs_out.strip_prefix(&requested) {
        Ok(rel) => Some(canon_root.join(rel)),
        Err(_) => real(&abs_out),
    };
    let stat = |abs: PathBuf| -> Option<SourceStat> {
        let rel_path = abs.strip_prefix(&requested).ok()?;
        if abs.starts_with(&abs_out)
            || canon_out
                .as_deref()
                .is_some_and(|out| canon_root.join(rel_path).starts_with(out))
        {
            return None;
        }
        let text = abs.to_str()?;
        let base = abs.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if let Some(sel) = &selected
            && !sel.contains(&extname(base).to_lowercase())
        {
            return None;
        }
        if !(parser_claims(text) || (selected.is_none() && deploy_format_of(text).is_some())) {
            return None;
        }
        let rel: Vec<&str> = rel_path
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect();
        let rel = rel.join("/");
        let only = &opts.only_dirs;
        if !only.is_empty()
            && !only
                .iter()
                .any(|d| rel == *d || rel.starts_with(&format!("{d}/")))
        {
            return None;
        }
        let meta = fs::metadata(&abs).ok()?;
        Some(SourceStat {
            rel,
            size: meta.len(),
            mtime_ms: mtime_ms(&meta),
        })
    };
    Ok(files.into_iter().filter_map(stat).collect())
}

/// Node's `mtimeMs`: `sec * 1e3 + nsec / 1e6`, from the time as libuv gives it.
#[cfg(unix)]
pub(crate) fn mtime_ms(meta: &fs::Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    meta.mtime() as f64 * 1e3 + meta.mtime_nsec() as f64 / 1e6
}

#[cfg(windows)]
pub(crate) fn mtime_ms(meta: &fs::Metadata) -> f64 {
    use std::os::windows::fs::MetadataExt;
    // libuv's uv__filetime_to_timespec: 100 ns ticks since 1601.
    const TICKS: i64 = 10_000_000;
    let t = meta.last_write_time() as i64 - 11_644_473_600 * TICKS;
    let (mut sec, mut nsec) = (t / TICKS, (t % TICKS) * 100);
    if nsec < 0 {
        sec -= 1;
        nsec += 1_000_000_000;
    }
    sec as f64 * 1e3 + nsec as f64 / 1e6
}

/// `JSON.stringify(stats.map((s) => [s.rel, s.size, s.mtimeMs]))`.
#[must_use]
pub fn to_json(stats: &[SourceStat]) -> String {
    let mut out = String::from("[");
    for (i, s) in stats.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("[\"");
        for c in s.rel.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    let _ = write!(out, "\\u{:04x}", c as u32);
                }
                c => out.push(c),
            }
        }
        let _ = write!(
            out,
            "\",{},{}]",
            js_number(s.size as f64),
            js_number(s.mtime_ms)
        );
    }
    out.push_str("]\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extname_follows_node() {
        for (name, want) in [
            ("a.ts", ".ts"),
            (".x", ""),
            ("..x", ".x"),
            ("..", ""),
            ("...", "."),
            ("a.", "."),
            ("a", ""),
            (".x.ts", ".ts"),
        ] {
            assert_eq!(extname(name), want, "{name}");
        }
    }

    #[test]
    fn skipped_paths_follow_typescript() {
        let none = HashSet::new();
        assert!(skipped_path("node_modules/a.ts", &none));
        assert!(skipped_path(".venv/a.py", &none));
        assert!(!skipped_path("examples/.test/a.ts", &none));
        assert!(skipped_path("src/.eslintrc.js", &none));
        let kb: HashSet<&str> = [".cache", ".git"].into();
        assert!(!skipped_path(".cache/a.ts", &kb));
        assert!(skipped_path(".git/a.ts", &kb));
    }

    #[test]
    fn json_escapes_as_json_stringify() {
        let s = [SourceStat {
            rel: "a\"\\\u{1}ü😀".into(),
            size: 3,
            mtime_ms: 1.5,
        }];
        assert_eq!(to_json(&s), "[[\"a\\\"\\\\\\u0001ü😀\",3,1.5]]\n");
        let c = [SourceStat {
            rel: "\u{8}\u{c}\n\r\t".into(),
            size: 0,
            mtime_ms: 0.0,
        }];
        assert_eq!(to_json(&c), "[[\"\\b\\f\\n\\r\\t\",0,0]]\n");
    }

    #[test]
    fn never_included_folders_stay_skipped() {
        let all: HashSet<&str> = [".git", ".trail", "dist"].into();
        assert!(should_skip_dir(".git", &all));
        assert!(should_skip_dir(".trail", &all));
        assert!(!should_skip_dir("dist", &all));
    }

    #[test]
    fn paths_resolve_lexically_as_node_does() {
        let cwd = std::env::current_dir().expect("cwd");
        assert_eq!(
            resolve(Path::new("./a/../b")).expect("resolve"),
            cwd.join("b")
        );
        let root = cwd.join("r");
        assert_eq!(join(&root, "a/./../b.ts"), root.join("b.ts"));
    }

    #[test]
    fn stage_records_collapse_and_skip_what_is_not_a_record() {
        let out = "H 100644 aa 1\ta.ts\0x\0Hx\0H 100644 no-tab\0? \0? nested/\0\
S 160000 bb 0\tsub\0M 100644 cc 2\ta.ts\0M 160000 dd 3\ta.ts\0? new.py\0";
        assert_eq!(
            stage_records(out),
            [
                ("a.ts", true, false),
                ("nested", false, true),
                ("sub", true, false),
                ("new.py", false, false),
            ]
        );
    }

    #[test]
    fn a_root_already_being_listed_yields_nothing() {
        let git = Git(PathBuf::from("/nonexistent/git"));
        let root = Path::new("/r");
        let mut active: HashSet<String> = [fold(root)].into();
        let got = git
            .recursive(
                root,
                root,
                &HashSet::new(),
                &Options::default(),
                &mut active,
            )
            .expect("ok");
        assert_eq!(got, Some(Vec::new()));
    }

    /// Bounded reads: past 64 MiB Git's listing is dropped and the program stopped.
    #[cfg(unix)]
    #[test]
    fn git_output_over_the_bound_is_refused() {
        let head = Git(PathBuf::from("/usr/bin/head"));
        let over = (MAX_GIT_OUTPUT + 1).to_string();
        assert!(
            head.list(Path::new("/"), &["-c", &over, "/dev/zero"])
                .is_none()
        );
        let at = MAX_GIT_OUTPUT.to_string();
        let got = head.list(Path::new("/"), &["-c", &at, "/dev/zero"]);
        assert_eq!(got.map(|v| v.len()), Some(MAX_GIT_OUTPUT));
    }

    #[test]
    fn extensions_are_normalised() {
        assert_eq!(norm_ext(" PY "), ".py");
        assert_eq!(norm_ext("\u{feff}.Go"), ".go");
        assert_eq!(norm_ext("\u{2028}.ts\u{a0}"), ".ts");
        // NEL is Unicode White_Space but not JavaScript's: `trim` keeps it.
        assert_eq!(norm_ext("\u{85}.ts"), ".\u{85}.ts");
    }

    #[cfg(not(unix))]
    #[test]
    fn is_loop_is_false_off_unix() {
        let err = std::io::Error::from_raw_os_error(1921);
        assert!(!is_loop(&err));
    }

    #[cfg(windows)]
    #[test]
    fn pre_epoch_mtime_with_subsecond_ticks_normalises_nanoseconds() {
        use std::time::{Duration, SystemTime};
        let path = std::env::temp_dir().join(format!("gg-index-mtime-{}.tmp", std::process::id()));
        let file = fs::File::create(&path).expect("create");
        file.set_modified(SystemTime::UNIX_EPOCH - Duration::new(1, 500_000_000))
            .expect("set_modified");
        drop(file);
        let meta = fs::metadata(&path).expect("stat");
        let got = mtime_ms(&meta);
        fs::remove_file(&path).expect("clean up");
        assert_eq!(got, -1500.0);
    }

    #[test]
    fn network_paths_are_told_from_local_ones() {
        for p in [
            "//server/share",
            r"\\server\share",
            r"\/server\share",
            r"\\.\pipe\x",
            r"\??\UNC\server\share",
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
        assert_eq!(refuse_network_links(&dir.join("rel/more")), Ok(()));
        assert_eq!(refuse_network_links(&dir.join("loop")), Ok(()));
        let err = refuse_network_links(&dir.join("to-net/repo")).expect_err("network");
        assert!(err.starts_with("refusing network symbolic link: "), "{err}");
        let dot = dir.join("real/.git");
        symlink(dir.join("real"), &dot).expect("link");
        assert_eq!(dot_git_safe(&dot), Some(false));
        fs::remove_dir_all(&dir).expect("clean up");
    }
}
