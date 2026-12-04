use std::path::{Path, PathBuf};

pub(super) enum NetKind {
    Local,
    UncShare,
    OtherNetwork,
}

fn normalize_net_slashes(path: &Path) -> String {
    path.to_string_lossy()
        .trim()
        .chars()
        .map(|c| if c == '\\' { '/' } else { c })
        .collect()
}

fn unc_body(norm: &str) -> Result<&str, NetKind> {
    if let Some(rest) = norm.strip_prefix("//?/") {
        let b = rest.as_bytes();
        if b.len() >= 2
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b.len() == 2 || b[2] == b'/')
        {
            return Err(NetKind::Local);
        }
        return rest
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("unc/"))
            .then(|| &rest[4..])
            .ok_or(NetKind::OtherNetwork);
    }
    if norm == "//." || norm.starts_with("//./") || norm.starts_with("/??/") {
        return Err(NetKind::OtherNetwork);
    }
    if let Some(body) = norm.strip_prefix("//") {
        return Ok(body);
    }
    let lower = norm.to_ascii_lowercase();
    let net_url = ["smb://", "cifs://", "nfs://"]
        .iter()
        .any(|p| lower.starts_with(p))
        || (lower.starts_with("file://") && !lower.starts_with("file:///"));
    Err(if net_url {
        NetKind::OtherNetwork
    } else {
        NetKind::Local
    })
}

pub(super) fn classify_path(path: &Path) -> NetKind {
    unc_body(&normalize_net_slashes(path)).map_or_else(|k| k, |_| NetKind::UncShare)
}

pub(crate) fn is_network_path(path: &Path) -> bool {
    !matches!(classify_path(path), NetKind::Local)
}

pub(crate) fn parse_unc_share(path: &Path) -> Option<(String, PathBuf, Vec<String>)> {
    let norm = normalize_net_slashes(path);
    let after = unc_body(&norm).ok()?;
    let mut parts = after.split('/');
    let raw_server = parts.next()?;
    let raw_share = parts.next()?;
    let server = raw_server.to_ascii_lowercase();
    let share = raw_share.to_ascii_lowercase();
    if server.is_empty()
        || share.is_empty()
        || matches!(server.as_str(), "." | ".." | "?")
        || matches!(share.as_str(), "." | "..")
    {
        return None;
    }
    let mut rest = Vec::new();
    for seg in parts {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            rest.pop()?;
        } else {
            rest.push(seg.to_string());
        }
    }
    #[cfg(windows)]
    let root = PathBuf::from(format!("\\\\{raw_server}\\{raw_share}"));
    #[cfg(not(windows))]
    let root = PathBuf::from(format!("//{raw_server}/{raw_share}"));
    Some((format!("{server}/{share}"), root, rest))
}

pub(crate) fn parse_unc_parts(path: &Path) -> Option<(String, Vec<String>)> {
    parse_unc_share(path).map(|(key, _, rest)| (key, rest))
}

pub(super) fn is_same_unc_share(candidate: &Path, boundary: &Path) -> bool {
    let (Some(cand), Some(bound)) = (parse_unc_parts(candidate), parse_unc_parts(boundary)) else {
        return false;
    };
    cand.0 == bound.0
}

#[cfg(test)]
pub(super) fn is_same_share_candidate(candidate: &Path, boundary: &Path) -> bool {
    let (Some(cand), Some(bound)) = (parse_unc_parts(candidate), parse_unc_parts(boundary)) else {
        return false;
    };
    cand.0 == bound.0
        && cand.1.len() >= bound.1.len()
        && bound
            .1
            .iter()
            .zip(&cand.1)
            .all(|(b, c)| b.eq_ignore_ascii_case(c))
}

pub(crate) fn verify_canon_preserving_share<F>(
    expected_input: &Path,
    canon: PathBuf,
    mut canon_fn: F,
) -> std::io::Result<PathBuf>
where
    F: FnMut(&Path) -> std::io::Result<PathBuf>,
{
    let Some((expected_key, share_root, _)) = parse_unc_share(expected_input) else {
        return if is_network_path(&canon) {
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "resolved to network path",
            ))
        } else {
            Ok(canon)
        };
    };
    if is_network_path(&canon) {
        let same = parse_unc_parts(&canon).is_some_and(|(actual, _)| actual == expected_key);
        return same.then_some(canon).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "resolved outside UNC share",
            )
        });
    }
    #[cfg(not(windows))]
    {
        let share_canon = canon_fn(&share_root)?;
        if share_canon.parent().is_some()
            && let Ok(tail) = canon.strip_prefix(&share_canon)
        {
            let mut out = share_root;
            if !tail.as_os_str().is_empty() {
                out.push(tail);
            }
            return Ok(out);
        }
    }
    #[cfg(windows)]
    let _ = (&mut canon_fn, share_root);
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        "resolved outside UNC share",
    ))
}
