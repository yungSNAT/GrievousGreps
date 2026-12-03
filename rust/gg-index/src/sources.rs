//! The file set a graph build parses and its stat metadata: `walkDir` and
//! `canonicalWalkRoot` (src/ingest/fs.ts) and `listSourceFiles` and `listSourceStats`
//! (src/graph/source-files.ts).
//!
//! Safety properties, each with a test in `tests/sources/` or `source_safety.rs`:
//! - Containment: every path listed is under the root; a path Git or the walk yields
//!   outside it is dropped, and the output directory is left out whether `--out-dir`
//!   spells it through a linked root or through the target's real path (stricter than
//!   TypeScript, which compares only lexically).
//! - Links: only the root itself is unwrapped when it is a link to a folder; inside the
//!   tree a link is never followed (Git's entries are `lstat`ed, the walk takes only real
//!   files and folders), and a tracked path under a folder that is now a link is left out.
//! - Network paths: a link on the way to the root whose target, at any hop, is a UNC share,
//!   a device path or a network URL is refused before it is followed. Git is started only
//!   on a `.git` that is a real folder or a file whose `gitdir:` names no network path,
//!   directly or through a link, and only when every `.git` below the root passes the same
//!   check (a scan of at most 100,000 folders that fails closed); a followed child must pass
//!   it too. A root below a link is checked at its real path, and a network root is refused.
//!   Not yet ported from TypeScript: the scan of Git's own metadata (config keys, `[include]`,
//!   `commondir`, alternates), the exact forms of a `gitdir:` line `canonicalGitDirTarget`
//!   accepts, and Git's sanitised environment, which also pins Git to the checked `.git`
//!   (`GIT_DIR`, `GIT_WORK_TREE`).
//! - Bounded reads: no source file is opened; size comes from metadata, and files over
//!   1,000,000 bytes are left out. A `.git` file is read only up to 4,096 bytes. Git's
//!   listing is read to 64 MiB at most, past which Git is stopped and the walk falls back
//!   to the file system, as Node's `maxBuffer` makes it.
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

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use crate::deploy::deploy_format_of;
use crate::json::js_number;
use crate::program::{find_program, fold, real, unverbatim};
use crate::source_files::parser_claims;
use crate::source_safety::{
    is_network_path, real_ancestors, refuse_network_links, safe_child_git, safe_git_context,
};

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

/// `canonicalWalkRoot`: a root reached through a link is replaced by its real path, so Git
/// and the `.git` checks see the folder Git works in. A root that is only a link to a
/// file stays as given. A network root is refused.
fn canonical_walk_root(abs: &Path) -> Result<PathBuf, String> {
    let Some(leaf_only) = refuse_network_links(abs)? else {
        return Ok(abs.to_path_buf());
    };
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
    Ok(if is_dir || !leaf_only {
        real
    } else {
        abs.to_path_buf()
    })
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
    if is_network_path(dir) || is_network_path(&requested) {
        return Err(format!("refusing network path: {}", dir.display()));
    }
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
#[path = "sources_tests.rs"]
mod tests;
