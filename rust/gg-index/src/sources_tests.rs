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
    assert_eq!(join(&root, &["a", "b.ts"]), root.join("a").join("b.ts"));
}

/// The path a Git-listed entry reaches, or None when it is refused; nothing is opened there.
#[cfg(windows)]
fn listed(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut seen = HashMap::new();
    let segs = listed_segments(rel)?;
    real_ancestors(root, &segs, &mut seen).then(|| join(root, &segs))
}

/// A `\` after a `/` must not let a segment be pushed whole: as a device path, a UNC share or
/// a rooted path it would replace the root. The folders the entry names exist under the root.
#[cfg(windows)]
#[test]
fn an_entry_is_split_once_and_never_leaves_the_root() {
    let root = std::env::temp_dir().join(format!("gg-index-split-{}", std::process::id()));
    drop(fs::remove_dir_all(&root));
    for dir in ["a/pipe/x", "a/host/share", "a/x"] {
        fs::create_dir_all(root.join(dir)).expect("mkdir");
    }
    for bad in [
        r"a/\\.\pipe\x\y.ts",
        r"a/\\host\share\y.ts",
        r"a/\x\y.ts",
        r"a\y.ts",
        "a//y.ts",
        "a/./y.ts",
        "./y.ts",
    ] {
        assert_eq!(listed(&root, bad), None, "{bad:?}");
    }
    assert_eq!(listed(&root, "a/x/y.ts"), Some(root.join(r"a\x\y.ts")));
    fs::remove_dir_all(&root).expect("clean up");
}

/// Windows trims a trailing space or dot from the last name it opens, so `d ` is checked as
/// `d` and `y.ts.` is opened as `y.ts`: an entry naming either is refused.
#[cfg(windows)]
#[test]
fn a_segment_windows_would_trim_is_refused() {
    let root = std::env::temp_dir().join(format!("gg-index-trim-{}", std::process::id()));
    drop(fs::remove_dir_all(&root));
    fs::create_dir_all(root.join("a/d")).expect("mkdir");
    for bad in ["a/d /y.ts", "a/d./y.ts", "a/y.ts ", "a/y.ts.", "a/y.ts. "] {
        assert_eq!(listed(&root, bad), None, "{bad:?}");
    }
    assert!(listed(&root, "a/d/y.ts").is_some());
    fs::remove_dir_all(&root).expect("clean up");
}

/// A DOS device name opens the device wherever it stands.
#[cfg(windows)]
#[test]
fn a_dos_device_segment_is_refused() {
    let root = std::env::temp_dir().join(format!("gg-index-device-{}", std::process::id()));
    drop(fs::remove_dir_all(&root));
    fs::create_dir_all(root.join("a")).expect("mkdir");
    for bad in [
        "a/NUL",
        "a/con.ts",
        "a/Aux.tar.gz",
        "a/prn",
        "a/COM1",
        "a/lpt9.ts",
        "a/COM\u{b9}",
        "a/lpt\u{b3}.ts",
        "a/nul .ts",
        "a/CON:x",
        "a/CONIN$",
        "a/conout$.ts",
        "a/y.ts:x",
        "a/d::$INDEX_ALLOCATION/y.ts",
    ] {
        assert_eq!(listed(&root, bad), None, "{bad:?}");
    }
    for good in [
        "a/COM10.ts",
        "a/CONSOLE.ts",
        "a/nul_x.ts",
        "a/LPT.ts",
        "a/xNUL",
    ] {
        assert!(listed(&root, good).is_some(), "{good:?}");
    }
    fs::remove_dir_all(&root).expect("clean up");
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
