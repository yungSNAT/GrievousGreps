//! Docker COPY and ADD source matching, with JavaScript's UTF-16 path ordering.

use std::collections::HashSet;

const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const ANY: u16 = b'?' as u16;
const CLASS_OPEN: u16 = b'[' as u16;
const CLASS_CLOSE: u16 = b']' as u16;
const NEGATE: u16 = b'^' as u16;
const DASH: u16 = b'-' as u16;

enum Token {
    Star,
    Any,
    Unit(u16),
    Class {
        negate: bool,
        ranges: Vec<(u16, u16)>,
    },
}

impl Token {
    fn matches(&self, unit: u16) -> bool {
        match self {
            Self::Star => false,
            Self::Any => true,
            Self::Unit(literal) => *literal == unit,
            Self::Class { negate, ranges } => {
                ranges
                    .iter()
                    .any(|&(low, high)| low <= unit && unit <= high)
                    != *negate
            }
        }
    }
}

/// A compiled COPY or ADD source. Stars match within one path segment.
pub struct DeployGlob(Vec<Vec<Token>>);

impl DeployGlob {
    /// Compiles a pattern, returning `None` for an unclosed or empty character class.
    /// Backslashes match literally, as in the TypeScript extractor.
    pub fn compile(pattern: &[u16]) -> Option<Self> {
        pattern
            .split(|unit| *unit == SLASH)
            .map(compile_segment)
            .collect::<Option<_>>()
            .map(Self)
    }

    /// Matches a path or a directory containing it.
    #[must_use]
    pub fn matches(&self, path: &[u16]) -> bool {
        let mut names = path.split(|unit| *unit == SLASH);
        self.0.iter().all(|tokens| {
            names
                .next()
                .is_some_and(|name| segment_matches(tokens, name))
        })
    }
}

fn compile_segment(mut pattern: &[u16]) -> Option<Vec<Token>> {
    let mut tokens = Vec::new();
    while let Some((&unit, rest)) = pattern.split_first() {
        pattern = rest;
        let token = match unit {
            STAR if matches!(tokens.last(), Some(Token::Star)) => continue,
            STAR => Token::Star,
            ANY => Token::Any,
            CLASS_OPEN => {
                let end = pattern.iter().position(|unit| *unit == CLASS_CLOSE)?;
                let body = &pattern[..end];
                pattern = &pattern[end + 1..];
                let negate = body.first() == Some(&NEGATE);
                let body = if negate { &body[1..] } else { body };
                if body.is_empty() {
                    return None;
                }
                Token::Class {
                    negate,
                    ranges: class_ranges(body),
                }
            }
            _ => Token::Unit(unit),
        };
        tokens.push(token);
    }
    Some(tokens)
}

fn class_ranges(mut body: &[u16]) -> Vec<(u16, u16)> {
    let mut ranges = Vec::new();
    while let Some((&low, rest)) = body.split_first() {
        if let [DASH, high, remainder @ ..] = rest {
            ranges.push((low, *high));
            body = remainder;
        } else {
            ranges.push((low, low));
            body = rest;
        }
    }
    ranges
}

fn segment_matches(tokens: &[Token], name: &[u16]) -> bool {
    let (mut token, mut unit) = (0, 0);
    let mut last_star = None;
    while unit < name.len() {
        match tokens.get(token) {
            Some(Token::Star) => {
                last_star = Some((token, unit));
                token += 1;
            }
            Some(atom) if atom.matches(name[unit]) => {
                token += 1;
                unit += 1;
            }
            _ => {
                let Some((star, matched_through)) = &mut last_star else {
                    return false;
                };
                // Let the last star consume one more unit before retrying its suffix.
                *matched_through += 1;
                unit = *matched_through;
                token = *star + 1;
            }
        }
    }
    tokens[token..].iter().all(|t| matches!(t, Token::Star))
}

/// Yields the file itself, then its descendants. The file list is sorted by UTF-16 code units.
/// A path of "." yields the entire list.
pub fn files_under<'a>(
    files: &'a [Vec<u16>],
    file_set: &HashSet<Vec<u16>>,
    path: &'a [u16],
) -> impl Iterator<Item = &'a [u16]> {
    let (exact, descendants) = if path == [b'.' as u16] {
        (None, files)
    } else {
        let lower_bound = |suffix| {
            files.partition_point(|candidate| {
                candidate
                    .iter()
                    .copied()
                    .lt(path.iter().copied().chain([suffix]))
            })
        };
        // '0' follows '/' in code unit order.
        let descendants = &files[lower_bound(SLASH)..lower_bound(b'0' as u16)];
        (file_set.contains(path).then_some(path), descendants)
    };
    exact
        .into_iter()
        .chain(descendants.iter().map(Vec::as_slice))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::utf16;

    #[test]
    fn copy_patterns_match_whole_segments_and_directory_prefixes() {
        for (pattern, path, expected) in [
            ("src/**/a[1-3]?.txt", "src/x/a2b.txt/nested", true),
            ("src/**/a[1-3]?.txt", "src/x/y/a2b.txt", false),
            ("x*a*b", "xxaab", true),
            ("x*a*b", "xxaac", false),
            ("[z-a]", "m", false),
            ("[^a-c]", "x", true),
            (r"a\*", r"a\file", true),
            ("?", "𐀀", false),
            ("??", "𐀀", true),
        ] {
            assert_eq!(
                DeployGlob::compile(&utf16(pattern))
                    .unwrap()
                    .matches(&utf16(path)),
                expected,
                "{pattern:?} against {path:?}"
            );
        }
        for pattern in ["[", "[]", "[^]"] {
            assert!(DeployGlob::compile(&utf16(pattern)).is_none(), "{pattern}");
        }

        let lone_surrogate = [0xd800];
        let pattern = DeployGlob::compile(&lone_surrogate).unwrap();
        assert!(pattern.matches(&lone_surrogate));
        assert!(!pattern.matches(&utf16("�")));
    }

    #[test]
    fn files_under_keeps_utf16_order_and_stops_at_the_next_prefix() {
        let files: Vec<_> = ["app", "app/𐀀", "app/\u{e000}", "app0", "apps"]
            .into_iter()
            .map(utf16)
            .collect();
        let set = files.iter().cloned().collect();
        let app = utf16("app");
        let dot = utf16(".");
        let missing = utf16("absent");
        assert_eq!(
            files_under(&files, &set, &app).collect::<Vec<_>>(),
            files[..3].iter().map(Vec::as_slice).collect::<Vec<_>>()
        );
        assert_eq!(files_under(&files, &set, &dot).count(), files.len());
        assert_eq!(files_under(&files, &set, &missing).count(), 0);
    }
}
