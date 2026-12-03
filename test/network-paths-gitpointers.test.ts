/**
 * Git pointer files (commondir and the `.git` file) are accepted only in a canonical form Git reads
 * byte for byte as preflight does; anything else makes hasSafeGitMetadata fail closed.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { gitOk, initCleanRepo, plantSymlink } from "./network-paths-fixtures.js";
import { hasSafeGitMetadata, hasSafeNestedGits, walkDir } from "../src/ingest/fs.js";
import { canonicalPointer } from "../src/util/safe-fs.js";

const COMMIT = ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init"];

// Git strips only trailing CRs and LFs and stops at a NUL, so whitespace and an embedded LF name
// another path to Git; a CR, a NUL or a second trailing LF reads as the same path and is refused
// conservatively.
const nonCanonical = (v: string) => [
  ` ${v}\n`, `${v} \n`, `${v}\r\n`, `\t${v}\n`, `${v}\t\n`, `${v}\0x\n`, `${v}\nx\n`, `${v}\n\n`,
];

function assertPointer(file: string, value: string, checkout: string, prefix = ""): void {
  rmSync(file, { force: true }); // Windows refuses to overwrite the hidden .git file Git writes.
  for (const ok of [`${value}\n`, value]) {
    writeFileSync(file, `${prefix}${ok}`);
    assert.equal(hasSafeGitMetadata(checkout), true, JSON.stringify(ok));
  }
  for (const bad of nonCanonical(value)) {
    writeFileSync(file, `${prefix}${bad}`);
    assert.equal(hasSafeGitMetadata(checkout), false, JSON.stringify(bad));
  }
  writeFileSync(file, `${prefix}${value}\n`);
}

// The reported specimen: commondir " " names G/<space>, whose alternates reach an unscanned store.
function plantSpaceCommonDir(gitDir: string, outside: string): void {
  writeFileSync(join(gitDir, "commondir"), " \n");
  mkdirSync(join(gitDir, " ", "refs"), { recursive: true });
  mkdirSync(join(gitDir, " ", "objects", "info"), { recursive: true });
  writeFileSync(join(gitDir, " ", "objects", "info", "alternates"), `${outside}\n`);
}

test("hasSafeGitMetadata accepts only canonical commondir and gitdir pointers in a standalone repository (S2)", (t) => {
  const root = tmpRepo("net-gitptr-standalone");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const gitDir = join(repo, ".git");
  assertPointer(join(gitDir, "commondir"), ".", repo);

  // A non-canonical pointer sends walkDir to its own walk, which keeps gitignored files.
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const no = 1;\n");
  writeFileSync(join(gitDir, "commondir"), " .\n");
  assert.equal(walkDir(repo).some((f) => f.endsWith("ignored.ts")), true);
  rmSync(join(gitDir, "commondir"));

  // Undecodable bytes are refused even when the decoded name exists.
  mkdirSync(join(gitDir, "\uFFFD"));
  writeFileSync(join(gitDir, "commondir"), Buffer.from([0xff, 0x0a]));
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(join(gitDir, "commondir"));
  // A metadata entry whose name did not decode is refused too (S6).
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(join(gitDir, "�"), { recursive: true });

  if (process.platform !== "win32") {
    plantSpaceCommonDir(gitDir, join(root, "outside-objects"));
    assert.equal(hasSafeGitMetadata(repo), false);
  }

  const sepWt = join(root, "sep-wt");
  mkdirSync(sepWt);
  writeFileSync(join(sepWt, "ok.ts"), "export const ok = 1;\n");
  gitOk(sepWt, ["init", "-q", "--separate-git-dir", join(root, "sep.git")]);
  const dotGit = join(sepWt, ".git");
  const target = readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").replace(/\n$/, "");
  assertPointer(dotGit, target, sepWt, "gitdir: ");
  for (const bad of [`gitdir:${target}\n`, `gitdir:\t${target}\n`, `x\ngitdir: ${target}\n`]) {
    writeFileSync(dotGit, bad);
    assert.equal(hasSafeGitMetadata(sepWt), false, JSON.stringify(bad));
  }
});

test("hasSafeGitMetadata accepts only canonical commondir and gitdir pointers in a linked worktree (S2)", (t) => {
  const root = tmpRepo("net-gitptr-linked");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, COMMIT);
  const wt = join(root, "wt");
  gitOk(repo, ["worktree", "add", "-q", wt]);
  const linkedGitDir = join(repo, ".git", "worktrees", "wt");
  const commonDir = join(linkedGitDir, "commondir");
  assertPointer(commonDir, readFileSync(commonDir, "utf8").replace(/\n$/, ""), wt);

  const dotGit = join(wt, ".git");
  const target = readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").replace(/\n$/, "");
  assertPointer(dotGit, target, wt, "gitdir: ");

  if (process.platform !== "win32") {
    plantSpaceCommonDir(linkedGitDir, join(root, "outside-objects"));
    assert.equal(hasSafeGitMetadata(wt), false);
  }
});

test("hasSafeGitMetadata checks every nested .git before Git's --others scan opens its metadata (S3)", (t) => {
  const root = tmpRepo("net-gitptr-nested");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const no = 1;\n");
  initCleanRepo(join(repo, "deps"), "clone");
  const usesGit = () => !walkDir(repo).some((f) => f.endsWith("ignored.ts"));
  assert.equal(hasSafeGitMetadata(repo), true);
  assert.equal(usesGit(), true);

  // An untracked child names metadata outside the repository.
  const meta = join(root, "meta");
  mkdirSync(join(meta, "refs"), { recursive: true });
  mkdirSync(join(meta, "objects"));
  writeFileSync(join(meta, "HEAD"), "ref: refs/heads/main\n");
  const child = join(repo, "a", "child");
  mkdirSync(child, { recursive: true });
  writeFileSync(join(child, ".git"), `gitdir: ${meta}\n`);
  assert.equal(hasSafeGitMetadata(repo), true);

  writeFileSync(join(meta, "commondir"), " .\n");
  assert.equal(hasSafeGitMetadata(repo), false);
  assert.equal(usesGit(), false);
  rmSync(join(meta, "commondir"));

  // The child's own walk is bounded. A directory Git is denied hides nothing from it; any other
  // error, such as a listed name that no longer exists, fails closed.
  assert.equal(hasSafeNestedGits(repo, 1), false);
  const origReaddir = fs.readdirSync;
  let code = "";
  mock.method(fs, "readdirSync", ((p: fs.PathLike, opts?: object) => {
    if (String(p).endsWith("deps")) throw Object.assign(new Error(code), { code });
    return origReaddir(p, opts as never);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  try {
    for (const [c, safe] of [["EACCES", true], ["EPERM", true], ["ENOENT", false], ["ELOOP", false]] as const) {
      code = c;
      assert.equal(hasSafeNestedGits(repo), safe, c);
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }

  // A name Node could not decode is joined as U+FFFD, another path than Git opens (S6).
  mkdirSync(join(repo, "�"));
  assert.equal(hasSafeNestedGits(repo), false);
  rmSync(join(repo, "�"), { recursive: true });
  if (process.platform === "linux") {
    // macOS refuses the byte; Windows names are UTF-16.
    const raw = Buffer.concat([Buffer.from(join(repo, "node_modules", "x")), Buffer.from([0xff])]);
    mkdirSync(raw, { recursive: true });
    fs.symlinkSync(meta, Buffer.concat([raw, Buffer.from("/.git")]));
    assert.equal(hasSafeGitMetadata(repo), false);
    assert.equal(usesGit(), false);
    rmSync(raw, { recursive: true });
  }

  // The reported specimen: the child's HEAD is a symlink out of its metadata.
  rmSync(join(meta, "HEAD"));
  writeFileSync(join(root, "outside-head"), "ref: refs/heads/main\n");
  if (!plantSymlink(t, join(root, "outside-head"), join(meta, "HEAD"), "file")) return;
  assert.equal(hasSafeGitMetadata(repo), false);
  assert.equal(usesGit(), false);
});

test("canonicalPointer refuses Windows values without both a drive and a root (S4)", () => {
  // Checkout C:\wt, gitdir D:\meta: Git reads commondir \common on C:, preflight would check D:.
  for (const bad of ["\\common\n", "/common", "C:common\n", "d:meta"]) {
    assert.equal(canonicalPointer(bad, "\\"), null, JSON.stringify(bad));
  }
  for (const ok of ["C:\\common\n", "D:/meta", "..\\..\n", "worktrees/wt"]) {
    assert.equal(canonicalPointer(ok, "\\"), ok.replace(/\n$/, ""), JSON.stringify(ok));
  }
  // POSIX Git reads the same bytes as an ordinary relative name or a rooted path.
  for (const ok of ["\\common\n", "/common\n", "C:common"]) {
    assert.equal(canonicalPointer(ok, "/"), ok.replace(/\n$/, ""), JSON.stringify(ok));
  }
});

// Git opens a link's target and a realpath by their bytes, so one Node decoded to U+FFFD may name
// another directory than preflight checks; any such path fails closed (S7).
test("hasSafeGitMetadata refuses a pointer whose link target or realpath may not have decoded (S7)", (t) => {
  const root = tmpRepo("net-gitptr-undecoded");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const no = 1;\n");
  initCleanRepo(join(repo, "deps"), "clone");
  const usesGit = () => !walkDir(repo).some((f) => f.endsWith("ignored.ts"));
  const child = join(repo, "a", "child");
  mkdirSync(child, { recursive: true });
  const plantMeta = (dir: string | Buffer) => {
    const at = (name: string) => (typeof dir === "string" ? join(dir, name) : Buffer.concat([dir, Buffer.from(`/${name}`)]));
    mkdirSync(at("refs"), { recursive: true });
    mkdirSync(at("objects"));
    writeFileSync(at("HEAD"), "ref: refs/heads/main\n");
  };
  const refuses = (link: string) => {
    writeFileSync(join(child, ".git"), `gitdir: ${link}\n`);
    assert.equal(hasSafeGitMetadata(repo), false);
    assert.equal(usesGit(), false);
  };

  // A path through a folder named U+FFFD, or a realpath holding one, is refused on every runner.
  assert.equal(hasSafeGitMetadata(initCleanRepo(join(root, "\uFFFD"), "repo")), false);
  assert.equal(hasSafeGitMetadata(repo), true);
  const origRealpath = fs.realpathSync;
  mock.method(fs, "realpathSync", Object.assign(
    (p: fs.PathLike) => `${origRealpath(p)}\uFFFD`,
    { native: origRealpath.native },
  ) as typeof fs.realpathSync);
  syncBuiltinESMExports();
  try {
    assert.equal(hasSafeGitMetadata(repo), false);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }

  // The twin the decoded target names, outside the walk root and safe.
  const twin = join(root, "\uFFFD-meta");
  plantMeta(twin);
  if (process.platform === "linux") {
    // The reported specimen: the real target's commondir leads outward. macOS refuses the byte;
    // Windows names are UTF-16.
    const real = Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff]), Buffer.from("-meta")]);
    plantMeta(real);
    fs.symlinkSync(join(root, "outside-common"), Buffer.concat([real, Buffer.from("/commondir")]));
    fs.symlinkSync(real, join(root, "byte-link"));
    refuses(join(root, "byte-link"));
  }

  // The safe control passes, then a literal U+FFFD target is refused as a possible decoding.
  const safe = join(root, "meta");
  plantMeta(safe);
  if (!plantSymlink(t, safe, join(root, "safe-link"), "dir")) return;
  writeFileSync(join(child, ".git"), `gitdir: ${join(root, "safe-link")}\n`);
  assert.equal(hasSafeGitMetadata(repo), true);
  assert.equal(usesGit(), true);
  fs.symlinkSync(twin, join(root, "literal-link"), "dir");
  refuses(join(root, "literal-link"));
});
