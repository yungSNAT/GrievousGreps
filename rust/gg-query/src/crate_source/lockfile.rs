//! Bounded, handle-based `Cargo.lock` discovery and strict TOML parsing.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub(super) use super::lockfile_net::is_network_path;
#[cfg(not(test))]
use super::lockfile_net::is_same_unc_share;
use super::lockfile_net::{NetKind, classify_path, parse_unc_share, verify_canon_preserving_share};
#[cfg(test)]
pub(super) use super::lockfile_net::{is_same_share_candidate, is_same_unc_share};
use super::manifest::{ReadFileError, read_bounded_regular_file};
use super::toml_strings::{parse_basic_string, parse_literal_string, parse_simple_toml_key};

pub(super) const MAX_LOCKFILE_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const MAX_LOCKFILES: usize = 16;
pub(super) const MAX_SCAN_DEPTH: usize = 2;
pub(super) const MAX_SCAN_ENTRIES: usize = 512;

pub(super) const SKIP_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    ".trail",
    "graft",
    "dist",
    "vendor",
];

#[derive(Debug, Clone)]
pub(super) struct LockPackage {
    pub name: String,
    pub version: String,
    pub source: Option<String>,
}

#[cfg(windows)]
fn prefix_norm(prefix: std::path::PrefixComponent<'_>) -> String {
    let raw = prefix
        .as_os_str()
        .to_string_lossy()
        .to_ascii_lowercase()
        .replace('/', "\\");
    if let Some(rest) = raw.strip_prefix("\\\\?\\unc\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = raw.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        raw
    }
}

fn normalize_lexical(path: &Path) -> Option<(String, Vec<OsString>)> {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut prefix = String::new();
    let mut segs = Vec::new();
    for comp in path.components() {
        match comp {
            #[cfg(windows)]
            Component::Prefix(p) => prefix = prefix_norm(p),
            #[cfg(not(windows))]
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
            #[cfg(windows)]
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                segs.pop()?;
            }
            Component::Normal(s) => {
                let b = s.as_encoded_bytes();
                if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                    return None;
                }
                segs.push(s.to_os_string());
            }
        }
    }
    Some((prefix, segs))
}

fn strip_lexical_base(
    cand: &(String, Vec<OsString>),
    bound: &(String, Vec<OsString>),
) -> Option<Vec<OsString>> {
    if cand.0 != bound.0 || cand.1.len() < bound.1.len() {
        return None;
    }
    #[cfg(windows)]
    let same = bound.1.iter().zip(&cand.1).all(|(b, c)| {
        b.to_str()
            .zip(c.to_str())
            .map_or(b == c, |(x, y)| x.eq_ignore_ascii_case(y))
    });
    #[cfg(not(windows))]
    let same = cand.1.starts_with(&bound.1);
    same.then(|| cand.1[bound.1.len()..].to_vec())
}

fn is_plain_relative(path: &Path) -> bool {
    !is_network_path(path)
        && path.is_relative()
        && !path.has_root()
        && !matches!(path.components().next(), Some(Component::Prefix(_)))
}

fn resolve_lexical_pair(candidate: &Path, boundary: &Path) -> Option<(PathBuf, PathBuf)> {
    let bound_kind = classify_path(boundary);
    let abs_bound = match bound_kind {
        NetKind::Local => std::path::absolute(boundary).ok()?,
        NetKind::UncShare => boundary.to_path_buf(),
        NetKind::OtherNetwork => return None,
    };
    let joined = if is_plain_relative(candidate) {
        abs_bound.join(candidate)
    } else if matches!(classify_path(candidate), NetKind::Local) {
        std::path::absolute(candidate).ok()?
    } else {
        candidate.to_path_buf()
    };
    match (classify_path(&joined), bound_kind) {
        (NetKind::Local, NetKind::Local) => Some((joined, abs_bound)),
        (NetKind::UncShare, NetKind::UncShare) if is_same_unc_share(&joined, &abs_bound) => {
            Some((joined, abs_bound))
        }
        _ => None,
    }
}

fn canonicalize_boundary_with<R, C>(
    abs_bound: &Path,
    resolve_dir: R,
    mut canon_fn: C,
) -> Option<PathBuf>
where
    R: FnOnce(&Path) -> std::io::Result<PathBuf>,
    C: FnMut(&Path) -> std::io::Result<PathBuf>,
{
    let safe_bound = resolve_dir(abs_bound).ok()?;
    let canon = canon_fn(&safe_bound).ok()?;
    verify_canon_preserving_share(abs_bound, canon, canon_fn).ok()
}

fn cand_prefix_matches_bound_with<M, C>(
    joined: &Path,
    cand_norm: &(String, Vec<OsString>),
    canon_bound: &Path,
    canon_bound_norm: &(String, Vec<OsString>),
    is_real_entry: &mut M,
    canon_fn: &mut C,
) -> Option<Vec<OsString>>
where
    M: FnMut(&Path, bool) -> bool,
    C: FnMut(&Path) -> std::io::Result<PathBuf>,
{
    let prefix_len = canon_bound_norm.1.len();
    if cand_norm.0 != canon_bound_norm.0 || cand_norm.1.len() < prefix_len {
        return None;
    }
    let (mut cur, skip) = if let Some((_, share_root, _)) = parse_unc_share(joined) {
        #[cfg(windows)]
        let s = 0usize;
        #[cfg(not(windows))]
        let s = 2usize;
        (share_root, s)
    } else {
        #[cfg(windows)]
        let root = PathBuf::from(format!("{}\\", cand_norm.0));
        #[cfg(not(windows))]
        let root = PathBuf::from("/");
        (root, 0)
    };
    for seg in cand_norm.1.get(skip..prefix_len)? {
        cur.push(seg);
        if !is_real_entry(&cur, true) {
            return None;
        }
    }
    let raw = canon_fn(&cur).ok()?;
    let verified = verify_canon_preserving_share(canon_bound, raw, &mut *canon_fn).ok()?;
    (verified == canon_bound).then(|| cand_norm.1[prefix_len..].to_vec())
}

fn is_real_non_symlink(path: &Path, need_dir: bool) -> bool {
    fs::symlink_metadata(path)
        .ok()
        .is_some_and(|m| !m.file_type().is_symlink() && (!need_dir || m.is_dir()))
}

pub(super) fn contained_canonical_with<R, M, C>(
    candidate: &Path,
    boundary: &Path,
    resolve_dir: R,
    mut is_real_entry: M,
    mut canon_fn: C,
) -> Option<PathBuf>
where
    R: FnOnce(&Path) -> std::io::Result<PathBuf>,
    M: FnMut(&Path, bool) -> bool,
    C: FnMut(&Path) -> std::io::Result<PathBuf>,
{
    let (joined, abs_bound) = resolve_lexical_pair(candidate, boundary)?;
    let canon_bound = canonicalize_boundary_with(&abs_bound, resolve_dir, &mut canon_fn)?;
    let cand_norm = normalize_lexical(&joined)?;
    let bound_norm = normalize_lexical(&abs_bound)?;
    let canon_bound_norm = normalize_lexical(&canon_bound)?;
    let rel_parts = strip_lexical_base(&cand_norm, &bound_norm)
        .or_else(|| strip_lexical_base(&cand_norm, &canon_bound_norm))
        .or_else(|| {
            cand_prefix_matches_bound_with(
                &joined,
                &cand_norm,
                &canon_bound,
                &canon_bound_norm,
                &mut is_real_entry,
                &mut canon_fn,
            )
        })?;

    let mut cur = canon_bound.clone();
    for (i, seg) in rel_parts.iter().enumerate() {
        cur.push(seg);
        if !is_real_entry(&cur, i + 1 < rel_parts.len()) {
            return None;
        }
    }
    let raw_cand = canon_fn(&cur).ok()?;
    let canon_cand = verify_canon_preserving_share(&canon_bound, raw_cand, canon_fn).ok()?;
    canon_cand.starts_with(&canon_bound).then_some(canon_cand)
}

pub(super) fn contained_canonical(candidate: &Path, boundary: &Path) -> Option<PathBuf> {
    contained_canonical_with(
        candidate,
        boundary,
        |p| crate::safe_io::resolve_dir_allow_same_share(p).map(|(b, _)| b),
        is_real_non_symlink,
        |p| fs::canonicalize(p),
    )
}

fn explicit_lockfile(repo: &Path, repo_canon: &Path, lf: &Path) -> Result<Vec<PathBuf>, String> {
    let canon = contained_canonical(lf, repo)
        .or_else(|| contained_canonical(lf, repo_canon))
        .ok_or_else(|| {
            format!(
                "lockfile {} is missing or escapes repository root {}",
                lf.display(),
                repo_canon.display()
            )
        })?;
    if !canon.is_file() {
        return Err(format!("lockfile {} is not a regular file", lf.display()));
    }
    Ok(vec![canon])
}

pub(super) fn discover_lockfiles(
    repo: &Path,
    repo_canon: &Path,
    explicit: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    if let Some(lf) = explicit {
        return explicit_lockfile(repo, repo_canon, lf);
    }
    let root_lock = repo_canon.join("Cargo.lock");
    if let Some(canon) = contained_canonical(&root_lock, repo_canon)
        && canon.is_file()
    {
        return Ok(vec![canon]);
    }
    let mut found = Vec::new();
    let mut visited = 0_usize;
    let mut exhausted = false;
    scan_lockfiles(
        repo_canon,
        repo_canon,
        0,
        &mut found,
        &mut visited,
        &mut exhausted,
    );
    if exhausted {
        return Err(format!(
            "lockfile scan budget exceeded under {}",
            repo_canon.display()
        ));
    }
    found.sort();
    if found.is_empty() {
        return Err(format!(
            "no Cargo.lock found under {}",
            repo_canon.display()
        ));
    }
    Ok(found)
}

fn scan_lockfiles(
    repo_canon: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<PathBuf>,
    visited: &mut usize,
    exhausted: &mut bool,
) {
    if depth > MAX_SCAN_DEPTH || *exhausted {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        *visited += 1;
        if *visited > MAX_SCAN_ENTRIES {
            *exhausted = true;
            return;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if ft.is_file() && name_str == "Cargo.lock" {
            if let Some(canon) = contained_canonical(&path, repo_canon) {
                if out.len() >= MAX_LOCKFILES {
                    *exhausted = true;
                    return;
                }
                out.push(canon);
            }
        } else if ft.is_dir() && !SKIP_DIRS.contains(&name_str.as_ref()) {
            subdirs.push(path);
        }
    }
    subdirs.sort();
    for sub in subdirs {
        scan_lockfiles(repo_canon, &sub, depth + 1, out, visited, exhausted);
        if *exhausted {
            return;
        }
    }
}

fn find_outside_toml_quotes(line: &str, needle: char) -> Option<usize> {
    let (mut in_double, mut in_single, mut escape) = (false, false, false);
    for (idx, ch) in line.char_indices() {
        if escape {
            escape = false;
            continue;
        }
        match ch {
            '\\' if in_double => escape = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            c if c == needle && !in_double && !in_single => return Some(idx),
            _ => {}
        }
    }
    None
}

/// Strip `# comment` outside quoted strings on a single TOML line.
pub(super) fn strip_toml_comment(line: &str) -> &str {
    match find_outside_toml_quotes(line, '#') {
        Some(idx) => line[..idx].trim(),
        None => line.trim(),
    }
}

/// Strict single-line TOML string parser shared with `toml_strings`.
pub(super) fn parse_toml_string_strict(raw: &str) -> Result<String, String> {
    let trimmed = strip_toml_comment(raw).trim();
    let mut pos = 0;
    let val = match trimmed.as_bytes().first() {
        Some(b'\'') => parse_literal_string(trimmed, &mut pos, true),
        Some(b'"') => parse_basic_string(trimmed, &mut pos, true),
        _ => return Err(format!("expected TOML string value, got \"{trimmed}\"")),
    }
    .map_err(ReadFileError::into_string)?;
    if !trimmed[pos..].trim().is_empty() {
        return Err("unexpected trailing tokens after TOML string".to_string());
    }
    Ok(val)
}

/// Decode a bare or quoted TOML key, failing closed on invalid key syntax.
fn parse_toml_key_strict(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty key in TOML".to_string());
    }
    let mut pos = 0;
    let key = parse_simple_toml_key(trimmed, &mut pos).map_err(ReadFileError::into_string)?;
    if !trimmed[pos..].trim().is_empty() {
        return Err(format!("invalid TOML key \"{trimmed}\""));
    }
    Ok(key)
}

fn split_toml_key_val(line: &str) -> Option<(&str, &str)> {
    let idx = find_outside_toml_quotes(line, '=')?;
    Some((&line[..idx], &line[idx + 1..]))
}

fn flush_pkg(
    packages: &mut Vec<LockPackage>,
    name: &mut Option<String>,
    ver: &mut Option<String>,
    src: &mut Option<String>,
    seen_keys: &mut HashSet<String>,
) {
    if let (Some(n), Some(v)) = (name.take(), ver.take()) {
        packages.push(LockPackage {
            name: n,
            version: v,
            source: src.take(),
        });
    } else {
        *name = None;
        *ver = None;
        *src = None;
    }
    seen_keys.clear();
}

fn array_bracket_delta(line: &str) -> isize {
    let mut in_double = false;
    let mut in_single = false;
    let mut escape = false;
    let mut delta = 0_isize;
    for ch in line.chars() {
        if escape {
            escape = false;
            continue;
        }
        match ch {
            '\\' if in_double => escape = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '[' if !in_double && !in_single => delta += 1,
            ']' if !in_double && !in_single => delta -= 1,
            _ => {}
        }
    }
    delta
}

pub(super) fn parse_cargo_lock(path: &Path) -> Result<Vec<LockPackage>, String> {
    let text =
        read_bounded_regular_file(path, MAX_LOCKFILE_BYTES).map_err(ReadFileError::into_string)?;
    let mut packages = Vec::new();
    let mut in_pkg = false;
    let mut cur_name: Option<String> = None;
    let mut cur_ver: Option<String> = None;
    let mut cur_src: Option<String> = None;
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut array_depth = 0_isize;

    for raw_line in text.lines() {
        let stripped = strip_toml_comment(raw_line);
        if stripped.is_empty() {
            continue;
        }
        if array_depth > 0 {
            array_depth = (array_depth + array_bracket_delta(stripped)).max(0);
            continue;
        }
        if stripped == "[[package]]" {
            flush_pkg(
                &mut packages,
                &mut cur_name,
                &mut cur_ver,
                &mut cur_src,
                &mut seen_keys,
            );
            in_pkg = true;
            continue;
        }
        if stripped.starts_with('[') {
            flush_pkg(
                &mut packages,
                &mut cur_name,
                &mut cur_ver,
                &mut cur_src,
                &mut seen_keys,
            );
            in_pkg = false;
            continue;
        }
        if !in_pkg {
            continue;
        }
        if let Some((raw_key, raw_val)) = split_toml_key_val(stripped) {
            let key = parse_toml_key_strict(raw_key)?;
            if !seen_keys.insert(key.clone()) {
                return Err(format!(
                    "duplicate key \"{key}\" in [[package]] table in {}",
                    path.display()
                ));
            }
            match key.as_str() {
                "name" => cur_name = Some(parse_toml_string_strict(raw_val)?),
                "version" => cur_ver = Some(parse_toml_string_strict(raw_val)?),
                "source" => cur_src = Some(parse_toml_string_strict(raw_val)?),
                _ => {
                    array_depth = array_bracket_delta(raw_val).max(0);
                }
            }
        }
    }
    flush_pkg(
        &mut packages,
        &mut cur_name,
        &mut cur_ver,
        &mut cur_src,
        &mut seen_keys,
    );
    Ok(packages)
}

#[cfg(test)]
#[path = "lockfile_tests.rs"]
mod tests;
