//! Reads part of a document, refusing any path that resolves outside the searched folder.

use std::fs;
use std::path::Path;

pub(crate) fn is_network_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let b = raw.trim().as_bytes();
    let sep = |c: u8| matches!(c, b'/' | b'\\');
    if b.len() >= 2 && sep(b[0]) && sep(b[1]) {
        return !(b.len() >= 6
            && b[2] == b'?'
            && sep(b[3])
            && b[4].is_ascii_alphabetic()
            && b[5] == b':'
            && (b.len() == 6 || sep(b[6])));
    }
    if b.len() >= 4 && sep(b[0]) && b[1] == b'?' && b[2] == b'?' && sep(b[3]) {
        return true;
    }
    ["smb://", "cifs://", "nfs://"]
        .iter()
        .any(|p| b.len() >= p.len() && b[..p.len()].eq_ignore_ascii_case(p.as_bytes()))
        || (b.len() >= 7
            && b[..7].eq_ignore_ascii_case(b"file://")
            && b.get(7).is_none_or(|&c| !sep(c)))
}

fn resolve_contained(root: &Path, rel: &str) -> Result<std::path::PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let shown = || crate::index::shown(&root);
    let outside = || format!("{rel}: outside {}", shown());
    let has_drive_or_root = rel.starts_with(['/', '\\'])
        || (rel.as_bytes().get(1) == Some(&b':')
            && rel.as_bytes().first().is_some_and(u8::is_ascii_alphabetic));
    if is_network_path(Path::new(rel)) || has_drive_or_root || rel.contains('\0') {
        return Err(outside());
    }
    let mut parts = Vec::new();
    for seg in rel.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.pop().is_none() {
                return Err(outside());
            }
        } else {
            parts.push(seg);
        }
    }
    if parts.is_empty() {
        return Err(outside());
    }
    let mut cur = root.clone();
    for seg in parts {
        cur.push(seg);
        let meta = fs::symlink_metadata(&cur).map_err(|e| format!("{rel}: {e}"))?;
        if meta.file_type().is_symlink() {
            return Err(outside());
        }
    }
    let full = fs::canonicalize(&cur).map_err(|e| format!("{rel}: {e}"))?;
    let ok = full.starts_with(&root);
    ok.then_some(full).ok_or_else(outside)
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
            "a\0b.md",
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
}
