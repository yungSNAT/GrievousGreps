//! Reads part of a document, refusing any path that resolves outside the searched folder.

use std::fs;
use std::path::Path;

fn is_sep(b: u8) -> bool {
    matches!(b, b'/' | b'\\')
}

fn is_local_verbatim(b: &[u8]) -> bool {
    matches!(
        b,
        [_, _, b'?', s, drive, b':', ..]
            if is_sep(*s) && drive.is_ascii_alphabetic() && b.get(6).is_none_or(|&c| is_sep(c))
    )
}

fn has_net_scheme(b: &[u8]) -> bool {
    if ["smb://", "cifs://", "nfs://"]
        .iter()
        .any(|p| b.len() >= p.len() && b[..p.len()].eq_ignore_ascii_case(p.as_bytes()))
    {
        return true;
    }
    b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"file://") && b.get(7).is_none_or(|&c| !is_sep(c))
}

pub(crate) fn is_network_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let b = raw.trim().as_bytes();
    if b.len() >= 2 && is_sep(b[0]) && is_sep(b[1]) {
        return !is_local_verbatim(b);
    }
    if matches!(b, [s0, b'?', b'?', s3, ..] if is_sep(*s0) && is_sep(*s3)) {
        return true;
    }
    has_net_scheme(b)
}

fn has_drive_prefix(b: &[u8]) -> bool {
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn clean_rel_parts(rel: &str) -> Option<Vec<&str>> {
    #[cfg(windows)]
    let bad_root = rel.starts_with(['/', '\\']);
    #[cfg(not(windows))]
    let bad_root = {
        let b = rel.as_bytes();
        rel.starts_with('/') || (b.len() >= 2 && is_sep(b[0]) && is_sep(b[1]))
    };
    if is_network_path(Path::new(rel)) || bad_root || rel.contains('\0') {
        return None;
    }
    #[cfg(windows)]
    let segs = rel.split(['/', '\\']);
    #[cfg(not(windows))]
    let segs = rel.split('/');
    let mut parts = Vec::new();
    for seg in segs {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop()?;
        } else if has_drive_prefix(seg.as_bytes()) {
            return None;
        } else {
            parts.push(seg);
        }
    }
    (!parts.is_empty()).then_some(parts)
}

fn resolve_contained(root: &Path, rel: &str) -> Result<std::path::PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let shown = || crate::index::shown(&root);
    let outside = || format!("{rel}: outside {}", shown());
    let parts = clean_rel_parts(rel).ok_or_else(outside)?;
    let mut cur = root.clone();
    for seg in parts {
        cur.push(seg);
        let meta = fs::symlink_metadata(&cur).map_err(|e| format!("{rel}: {e}"))?;
        if meta.file_type().is_symlink() {
            return Err(outside());
        }
    }
    let full = fs::canonicalize(&cur).map_err(|e| format!("{rel}: {e}"))?;
    full.starts_with(&root).then_some(full).ok_or_else(outside)
}

/// Lines `from` (1-based) onwards of `rel` under `root`, at most `count` of them when given.
pub fn slice(root: &Path, rel: &str, from: usize, count: Option<usize>) -> Result<String, String> {
    let full = resolve_contained(root, rel)?;
    let size = fs::metadata(&full)
        .map_err(|e| format!("{rel}: {e}"))?
        .len();
    if size > crate::index::MAX_BYTES {
        return Err(format!(
            "{rel}: over the index's 4 MiB limit ({size} bytes)"
        ));
    }
    let bytes = fs::read(&full).map_err(|e| format!("{rel}: {e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let lines = text.lines().skip(from.saturating_sub(1));
    let mut out = String::new();
    for line in lines.take(count.unwrap_or(usize::MAX)) {
        out.push_str(line);
        out.push('\n');
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::slice;

    #[test]
    fn slices_lines_and_refuses_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.md"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(dir.path().join("secret.md"), "outside\n").unwrap();
        assert_eq!(slice(&root, "a.md", 2, Some(1)).unwrap(), "two\n");
        assert_eq!(slice(&root, "a.md", 1, None).unwrap(), "one\ntwo\nthree\n");
        assert!(
            slice(&root, "../secret.md", 1, None)
                .unwrap_err()
                .contains("outside")
        );
        assert!(slice(&root, "missing.md", 1, None).is_err());
    }

    #[test]
    fn refuses_a_file_over_the_index_limit() {
        let dir = tempfile::tempdir().unwrap();
        let big = vec![b'a'; crate::index::MAX_BYTES as usize + 1];
        std::fs::write(dir.path().join("big.txt"), big).unwrap();
        assert!(
            slice(dir.path(), "big.txt", 1, Some(1))
                .unwrap_err()
                .contains("over the index's 4 MiB limit")
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_link_out_of_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(dir.path().join("secret.md"), "outside\n").unwrap();
        std::fs::write(outside.join("nested.md"), "secret\n").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret.md"), root.join("link.md")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("symdir")).unwrap();
        assert!(
            slice(&root, "link.md", 1, None)
                .unwrap_err()
                .contains("outside")
        );
        assert!(
            slice(&root, "symdir/nested.md", 1, None)
                .unwrap_err()
                .contains("outside")
        );
    }

    #[cfg(windows)]
    #[test]
    fn refuses_an_intermediate_junction_dir() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("nested.md"), "secret\n").unwrap();
        let st = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.join("symdir"))
            .arg(&outside)
            .status()
            .unwrap();
        assert!(st.success());
        assert!(
            slice(&root, "symdir/nested.md", 1, None)
                .unwrap_err()
                .contains("outside")
        );
    }

    #[test]
    fn refuses_network_and_unc_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("a.md"), "one\n").unwrap();
        assert_eq!(slice(&root, "./sub/../a.md", 1, None).unwrap(), "one\n");

        for bad in [
            "\\\\0.0.0.0\\share\\a.md",
            "//0.0.0.0/share/a.md",
            "\\/0.0.0.0/share/a.md",
            "/\\0.0.0.0\\share\\a.md",
            "\\\\?\\UNC\\0.0.0.0\\share\\a.md",
            "\\\\.\\pipe\\a",
            "\\??\\UNC\\0.0.0.0\\share\\a.md",
            "smb://0.0.0.0/share/a.md",
            "cifs://0.0.0.0/share/a.md",
            "nfs://0.0.0.0/share/a.md",
            "file://0.0.0.0/share/a.md",
            "C:\\Windows\\System32\\a.md",
            "\\\\?\\C:\\Windows\\win.ini",
            "a\0b.md",
            "sub/../D:escape",
            "D:escape",
            ".",
            "",
        ] {
            let err = slice(&root, bad, 1, None).unwrap_err();
            assert!(
                err.contains("outside"),
                "expected outside error for {bad}: {err}"
            );
        }
        assert!(!super::is_network_path(std::path::Path::new(
            "\\\\?\\C:\\repo\\a.md"
        )));
        assert!(!super::is_network_path(std::path::Path::new("\\\\?\\C:")));
        assert!(!super::is_network_path(std::path::Path::new(
            "file:///tmp/a.md"
        )));
        assert!(!super::is_network_path(std::path::Path::new("docs/a.md")));
    }

    #[cfg(unix)]
    #[test]
    fn preserves_literal_backslashes_on_unix() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a\\b.md"), "backslash\n").unwrap();
        let lead = format!("{}/\\foo.md", root.display());
        std::fs::write(&lead, "lead\n").unwrap();
        std::fs::write(root.join("a").join("b.md"), "nested\n").unwrap();
        assert_eq!(slice(&root, "a\\b.md", 1, None).unwrap(), "backslash\n");
        assert_eq!(slice(&root, "\\foo.md", 1, None).unwrap(), "lead\n");
        assert_eq!(slice(&root, "a/b.md", 1, None).unwrap(), "nested\n");
    }
}
