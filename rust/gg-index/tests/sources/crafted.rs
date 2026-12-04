//! Path safety against trees an attacker shapes: a `.git/index` naming paths `git update-index`
//! would refuse, and roots and `.git` files that reach a link or a network share. Each test
//! fails without the check it names; the same checks stand in `hasRealAncestors`,
//! `canonicalWalkRoot` and `hasSafeGitMetadata` (src/ingest/fs.ts).

use std::fs;
use std::path::{Path, PathBuf};

use gg_index::sources::{Options, walk_dir};

#[cfg(unix)]
use crate::support::Scratch;
use crate::support::{command, exec, git, scratch, write};

const EMPTY_BLOB: [u8; 20] = [
    0xe6, 0x9d, 0xe2, 0x9b, 0xb2, 0xd1, 0xd6, 0x43, 0x4b, 0x8b, 0x29, 0xae, 0x77, 0x5a, 0xd8, 0xb2,
    0xe6, 0x0c, 0x53, 0x91,
];

/// `git init`, then an index (version 2) holding each `(mode, name)` verbatim. Git reads an
/// all-zero checksum as one it need not verify, so no hash is computed.
fn craft_index(root: &Path, entries: &[(u32, &str)]) {
    git(root, &["init", "-q"]);
    let mut sorted = entries.to_vec();
    sorted.sort_by_key(|e| e.1);
    let mut data = b"DIRC".to_vec();
    data.extend(2u32.to_be_bytes());
    data.extend((sorted.len() as u32).to_be_bytes());
    for (mode, name) in sorted {
        let mut entry = vec![0u8; 24];
        entry.extend(mode.to_be_bytes());
        entry.extend([0u8; 12]);
        entry.extend(EMPTY_BLOB);
        entry.extend((name.len() as u16).to_be_bytes());
        entry.extend(name.as_bytes());
        entry.resize(entry.len() + 8 - entry.len() % 8, 0);
        data.extend(entry);
    }
    data.extend([0u8; 20]);
    fs::write(root.join(".git/index"), data).expect("index");
}

fn sorted(mut files: Vec<PathBuf>) -> Vec<PathBuf> {
    files.sort();
    files
}

/// A gitlink named `..` is a path above the root: Git must never be started there.
#[test]
fn a_gitlink_named_dot_dot_never_starts_git_above_the_root() {
    let base = scratch("gitlink-dotdot");
    let inner = base.join("outer").join("inner");
    write(&base, "outer/o.ts", 1);
    write(&inner, "i.ts", 1);
    git(&base.join("outer"), &["init", "-q"]);
    craft_index(&inner, &[(0o160_000, ".."), (0o100_644, "i.ts")]);
    let opts = Options {
        follow_submodules: true,
        ..Options::default()
    };
    assert_eq!(
        sorted(walk_dir(&inner, &opts).expect("walk")),
        [inner.join("i.ts")]
    );
}

/// Windows reads `\` as a separator, so these names climb, name a drive or a share, or pass
/// through a junction made after the file was tracked.
#[cfg(windows)]
#[test]
fn backslash_and_absolute_entries_never_leave_the_root() {
    let base = scratch("entries-windows");
    let root = base.join("a").join("root");
    write(&base, "outside/secret.ts", 1);
    write(&root, "ok.ts", 1);
    let junction = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(root.join("d"))
        .arg(base.join("outside"))
        .output()
        .expect("cmd");
    assert!(junction.status.success());
    let absolute = base.join("outside/secret.ts");
    craft_index(
        &root,
        &[
            (0o100_644, r"..\..\outside\secret.ts"),
            (0o100_644, r"d\secret.ts"),
            (0o100_644, absolute.to_str().expect("utf-8")),
            (0o100_644, r"\\gg280-absent-host.invalid\share\x.ts"),
            (0o100_644, "ok.ts"),
        ],
    );
    assert_eq!(
        sorted(walk_dir(&root, &Options::default()).expect("walk")),
        [root.join("ok.ts")]
    );
}

/// Windows trims a trailing space or dot from the last name of a path, so a file named
/// `s.ts ` would be statted through a link named `s.ts`: such a name is passed over. The
/// real `s.ts ` is over the size bound, so only the link's small target could list it.
#[cfg(windows)]
#[test]
fn a_name_windows_would_trim_is_passed_over() {
    let base = scratch("trimmed-name");
    write(&base, "outside/secret.ts", 25);
    let root = base.join("root");
    write(&root, "a.ts", 1);
    let verbatim = PathBuf::from(format!(r"\\?\{}", root.join("s.ts ").display()));
    fs::write(&verbatim, vec![b'x'; 1_000_001]).expect("write");
    std::os::windows::fs::symlink_file(base.join("outside/secret.ts"), root.join("s.ts"))
        .expect("link");
    let got = walk_dir(&root, &Options::default()).expect("walk");
    fs::remove_file(&verbatim).expect("rm");
    assert_eq!(got, [root.join("a.ts")]);
}

/// A root named as a network path is refused as `canonicalWalkRoot` refuses it.
#[test]
fn a_network_root_is_refused() {
    let root = if cfg!(windows) {
        Path::new(r"\\gg280-absent-host.invalid\share\repo")
    } else {
        Path::new("//gg280-absent-host.invalid/share/repo")
    };
    let out = exec(root, &[]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("refusing network path"), "{err}");
}

/// A link target rooted without a drive is read on the link's own drive, not the process's:
/// the network link behind it is found whichever drive the process runs on.
#[cfg(windows)]
#[test]
fn a_rooted_link_target_stays_on_the_links_drive() {
    use std::os::windows::fs::symlink_dir;
    let base = scratch("rooted-target");
    symlink_dir(r"\\gg280-absent-host.invalid\share\x", base.join("net")).expect("link");
    let net = base.join("net");
    let net = net.to_str().expect("utf-8");
    let drive = &net[..1];
    symlink_dir(&net[2..], base.join("root")).expect("link");
    let other = ('C'..='Z')
        .map(|d| format!(r"{d}:\"))
        .find(|p| !p.starts_with(drive) && Path::new(p).exists())
        .expect("a second drive");
    let out = command(&base.join("root"), &[])
        .current_dir(other)
        .output()
        .expect("spawn");
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("refusing network symbolic link"), "{err}");
}

/// A root below a link is checked at its real path, where Git works: `.git` is looked up
/// there, not along the path as written.
#[cfg(unix)]
#[test]
fn a_root_below_a_link_has_its_real_git_checked() {
    let base = scratch("root-below-link");
    let evil = base.join("evil");
    fs::create_dir_all(evil.join(".git")).expect("mkdir");
    write(&evil, "sub/a/b/x/f.ts", 1);
    fs::write(
        evil.join("sub/a/.git"),
        "gitdir: //gg280-absent-host.invalid/share/x\n",
    )
    .expect("git file");
    std::os::unix::fs::symlink(evil.join("sub/a/b"), evil.join("l")).expect("link");
    let control = base.join("control");
    fs::create_dir_all(control.join(".git")).expect("mkdir");
    let probe = GitProbe::new("probe-below-link");
    assert!(probe.started(&control), "control: the probe is found");
    assert!(!probe.started(&evil.join("l/x")));
}

/// A `.git` file naming a gitdir through a link to a network path is as unsafe as one
/// naming the path itself.
#[cfg(unix)]
#[test]
fn a_gitdir_reached_through_a_link_to_a_network_path_is_unsafe() {
    let base = scratch("gitdir-through-link");
    let root = base.join("root");
    write(&root, "a.ts", 1);
    std::os::unix::fs::symlink("//gg280-absent-host.invalid/share/x/.git", base.join("l"))
        .expect("link");
    let probe = GitProbe::new("probe-gitdir-link");
    fs::write(root.join(".git"), "gitdir: ../l\n").expect("git file");
    assert!(!probe.started(&root));
    fs::write(root.join(".git"), "gitdir: ../real\n").expect("git file");
    assert!(probe.started(&root), "control: a gitdir that is no link");
}

/// A fake `git` that leaves a marker when it is started.
#[cfg(unix)]
struct GitProbe {
    bin: Scratch,
    marker: PathBuf,
}

#[cfg(unix)]
impl GitProbe {
    fn new(name: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let bin = scratch(name);
        let marker = bin.join("started");
        let exe = bin.join("git");
        fs::write(
            &exe,
            format!("#!/bin/sh\n: > '{}'\nexit 1\n", marker.display()),
        )
        .expect("fake git");
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).expect("chmod");
        Self { bin, marker }
    }

    /// Whether `sources` on `root` started Git.
    fn started(&self, root: &Path) -> bool {
        drop(fs::remove_file(&self.marker));
        let mut cmd = command(root, &[]);
        cmd.env("PATH", &*self.bin);
        drop(cmd.output().expect("spawn"));
        self.marker.exists()
    }
}
