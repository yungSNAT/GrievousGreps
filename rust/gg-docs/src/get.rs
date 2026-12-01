//! Reads part of a document, refusing any path that resolves outside the searched folder.

use std::fs;
use std::path::Path;

pub(crate) fn is_network_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    let trimmed = text.trim();
    let norm: String = trimmed
        .chars()
        .map(|c| if c == '\\' { '/' } else { c })
        .collect();
    if let Some(rest) = norm.strip_prefix("//?/") {
        let b = rest.as_bytes();
        if b.len() >= 2
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b.len() == 2 || b[2] == b'/')
        {
            return false;
        }
    }
    if norm.starts_with("//") || norm.starts_with("/??/") {
        return true;
    }
    let lower = norm.to_ascii_lowercase();
    lower.starts_with("smb://")
        || lower.starts_with("cifs://")
        || lower.starts_with("nfs://")
        || (lower.starts_with("file://") && !lower.starts_with("file:///"))
}

/// Lines `from` (1-based) onwards of `rel` under `root`, at most `count` of them when given.
pub fn slice(root: &Path, rel: &str, from: usize, count: Option<usize>) -> Result<String, String> {
    let root = fs::canonicalize(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let has_drive_or_root = rel.starts_with(['/', '\\'])
        || (rel.as_bytes().get(1) == Some(&b':')
            && rel.as_bytes().first().is_some_and(u8::is_ascii_alphabetic));
    if is_network_path(Path::new(rel)) || has_drive_or_root {
        return Err(format!("{rel}: outside {}", crate::index::shown(&root)));
    }
    let full = fs::canonicalize(root.join(rel)).map_err(|e| format!("{rel}: {e}"))?;
    if !full.starts_with(&root) {
        return Err(format!("{rel}: outside {}", crate::index::shown(&root)));
    }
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
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(dir.path().join("secret.md"), "outside\n").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret.md"), root.join("link.md")).unwrap();
        assert!(
            slice(&root, "link.md", 1, None)
                .unwrap_err()
                .contains("outside")
        );
    }

    #[test]
    fn refuses_network_and_unc_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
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
