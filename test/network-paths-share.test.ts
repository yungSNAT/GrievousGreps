/**
 * Regression checks for same-share UNC crate-source resolution, linkLeavingRoot
 * error handling, and git-walk ancestor/metadata hardening.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, posix, resolve, sep, win32 } from "node:path";
import { tmpRepo, viaShare } from "./helpers.js";
import { plantSymlink, withFsProbes } from "./network-paths-fixtures.js";
import { resolveCrateSource } from "../src/graph/crate-source.js";
import { containedRealpath } from "../src/graph/crate-source-fs.js";
import { hasRealAncestors, hasSafeGitMetadata, walkDir } from "../src/ingest/fs.js";
import {
  containedRelativeParts,
  isNetworkPath,
  joinPreservingRoot,
  joinPreservingRootWith,
  parseUncShare,
  resolvePreservingRoot,
  sameShareParts,
  splitUncPrefix,
} from "../src/util/paths.js";
import {
  ensureDirInside,
  linkLeavingRoot,
  readFileInside,
  removeFileInside,
  resolveInside,
  safeRealpath,
  safeRealpathAllowSameShare,
  verifyShareRealpath,
  writeFileInside,
} from "../src/util/safe-fs.js";

function gitOk(cwd: string, args: string[]): void {
  assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0);
}

const fakeStat = (kind: "link" | "dir") =>
  ({ isSymbolicLink: () => kind === "link", isDirectory: () => kind === "dir", isFile: () => false }) as unknown as fs.Stats;

const normKey = (p: fs.PathLike) => String(p).replaceAll("\\", "/");
const REPO_KEY = "//host/share/repo";

function mapShareRepo(repoDir: string, raw: string): string {
  const tail = raw.slice(REPO_KEY.length).replace(/^\/+/, "");
  return tail ? join(repoDir, ...tail.split("/")) : repoDir;
}

function fakeRealpath(repoDir: string, p: fs.PathLike, orig: typeof fs.realpathSync, calls: string[]): string | Buffer {
  const k = normKey(p);
  const kl = k.toLowerCase();
  if (kl.startsWith("//host/share")) calls.push(k);
  if (kl === "//host/share/bad-real") return `${sep}${sep}evil${sep}share${sep}real`;
  if (kl === "//host/share") return `${sep}${sep}host${sep}share`;
  if (kl.startsWith(REPO_KEY)) {
    orig(mapShareRepo(repoDir, k));
    const uncRepo = `${sep}${sep}host${sep}share${sep}repo`;
    const tail = k.slice(REPO_KEY.length).replace(/^\/+/, "");
    return tail ? joinPreservingRoot(uncRepo, ...tail.split("/")) : uncRepo;
  }
  return orig(p);
}

function withUncShareMock(repoDir: string, links: Record<string, string>, fn: (realCalls: string[]) => void): void {
  const real = {
    lstat: fs.lstatSync,
    stat: fs.statSync,
    readlink: fs.readlinkSync,
    real: fs.realpathSync,
    opendir: fs.opendirSync,
    open: fs.openSync,
    readFile: fs.readFileSync,
  };
  const calls: string[] = [];
  const mocks = [
    mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const k = normKey(p).toLowerCase();
      if (k in links) return fakeStat("link");
      if (k === "//host/share" || k === "//host/share/sub" || k === "//host/share/bad-real") return fakeStat("dir");
      return k.startsWith(REPO_KEY) ? real.lstat(mapShareRepo(repoDir, normKey(p)), opts) : real.lstat(p, opts);
    }),
    mock.method(fs, "statSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) =>
      normKey(p).toLowerCase().startsWith(REPO_KEY) ? real.stat(mapShareRepo(repoDir, normKey(p)), opts) : real.stat(p, opts)),
    mock.method(fs, "readlinkSync", (p: fs.PathLike) => links[normKey(p).toLowerCase()] ?? real.readlink(p)),
    mock.method(fs, "opendirSync", (p: fs.PathLike) =>
      normKey(p).toLowerCase().startsWith(REPO_KEY) ? real.opendir(mapShareRepo(repoDir, normKey(p))) : real.opendir(p)),
    mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode) =>
      normKey(p).toLowerCase().startsWith(REPO_KEY) ? real.open(mapShareRepo(repoDir, normKey(p)), flags) : real.open(p, flags)),
    mock.method(fs, "readFileSync", ((p: fs.PathOrFileDescriptor, opts?: fs.WriteFileOptions) =>
      typeof p === "string" && normKey(p).toLowerCase().startsWith(REPO_KEY)
        ? real.readFile(mapShareRepo(repoDir, normKey(p)), opts as never)
        : real.readFile(p, opts as never)) as typeof fs.readFileSync),
    mock.method(fs, "realpathSync", (p: fs.PathLike) => fakeRealpath(repoDir, p, real.real, calls)),
  ];
  syncBuiltinESMExports();
  try {
    fn(calls);
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
}

test("safeRealpathAllowSameShare and crate-source support same-share UNC and block cross-share links before realpathSync", (t) => {
  const root = tmpRepo("net-same-share");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const cargoHome = join(root, "cargo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(cargoHome, { recursive: true });
  writeFileSync(join(repo, "Cargo.lock"), '[[package]]\nname = "rdep"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n');

  assert.equal(safeRealpathAllowSameShare(repo), safeRealpath(repo));
  assert.throws(() => safeRealpathAllowSameShare("smb://0.0.0.0/share/repo"), /refusing network path/);
  assert.throws(() => safeRealpathAllowSameShare("//host/share/sub/../.."), /refusing network path/);
  assert.throws(() => safeRealpath("//host/share/repo"), /refusing network path/);

  const links: Record<string, string> = {
    "//host/share/alias": "//host/share/repo",
    "//host/share/sub/rel": "../repo",
    "//host/share/cross": "\\\\evil\\share\\x",
    "//host/share/escape-up": "../../outside",
    "//host/share/escape-abs": sep === "\\" ? "C:\\Windows" : "/etc/passwd",
  };
  withUncShareMock(repo, links, (realCalls) => {
    const uncRepo = `${sep}${sep}host${sep}share${sep}repo`;
    assert.equal(safeRealpathAllowSameShare("//host/share"), `${sep}${sep}host${sep}share`);
    assert.equal(safeRealpathAllowSameShare("//host/share/alias"), uncRepo);
    assert.equal(safeRealpathAllowSameShare("//host/share/sub/rel"), uncRepo);
    assert.equal(containedRealpath(`${uncRepo}${sep}Cargo.lock`, uncRepo), `${uncRepo}${sep}Cargo.lock`);

    const rep = resolveCrateSource({ crateName: "rdep", repo: "//host/share/repo", cargoHome });
    assert.equal(rep.matches[0]?.name, "rdep");
    assert.equal(rep.matches[0]?.status, "not_cached");

    for (const bad of ["//host/share/cross", "//host/share/escape-up", "//host/share/escape-abs", "//host/share/bad-real"]) {
      assert.throws(() => safeRealpathAllowSameShare(bad), /refusing network symbolic link/);
    }
    assert.equal(containedRealpath("//host/share/cross/Cargo.lock", "//host/share/cross"), null);
    assert.equal(realCalls.some((c) => c.includes("cross") || c.includes("escape-") || c.includes("evil")), false);
  });

  const shared = viaShare(repo);
  if (shared) {
    assert.equal(safeRealpathAllowSameShare(shared), realpathSync(shared));
    assert.equal(resolveCrateSource({ crateName: "rdep", repo: shared, cargoHome }).matches[0]?.name, "rdep");
  }
});

test("joinPreservingRoot preserves //server/share on POSIX and explicit/scanned UNC lockfiles work", (t) => {
  assert.equal(joinPreservingRootWith("//host/share/repo", ["Cargo.lock"], posix), "//host/share/repo/Cargo.lock");
  assert.equal(joinPreservingRootWith("//host/share", ["Cargo.lock"], posix), "//host/share/Cargo.lock");
  assert.equal(joinPreservingRootWith("//host/share", ["."], posix), "//host/share");
  assert.equal(joinPreservingRootWith("//host/share/repo", [".."], posix), "//host/share");
  assert.equal(joinPreservingRootWith("\\\\host\\share\\repo", ["sub", "Cargo.lock"], win32), "\\\\host\\share\\repo\\sub\\Cargo.lock");

  const root = tmpRepo("net-unc-scan");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const cargoHome = join(root, "cargo");
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(cargoHome, { recursive: true });
  writeFileSync(join(repo, "sub", "Cargo.lock"), '[[package]]\nname = "rdep"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n');

  withUncShareMock(repo, {}, () => {
    const exp = resolveCrateSource({ crateName: "rdep", repo: "//host/share/repo", cargoHome, lockfile: "sub/Cargo.lock" });
    assert.equal(exp.matches[0]?.lockfile, "sub/Cargo.lock");
    const scanned = resolveCrateSource({ crateName: "rdep", repo: "//host/share/repo", cargoHome });
    assert.equal(scanned.matches[0]?.lockfile, "sub/Cargo.lock");
  });
});

test("linkLeavingRoot handles intermediate regular files and EACCES non-fatally", (t) => {
  const root = tmpRepo("net-link-enotdir");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plain = join(root, "plain");
  writeFileSync(plain, "x\n");
  assert.equal(linkLeavingRoot(root, join(plain, "sub.ts")), null);

  const realLstat = fs.lstatSync;
  const eacces = mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    if (String(p) === join(root, "a.ts")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(linkLeavingRoot(root, join(root, "a.ts")), null);
  } finally {
    eacces.mock.restore();
    syncBuiltinESMExports();
  }
});

test("hasSafeGitMetadata and hasRealAncestors reject UNC, symlinks, files and escapes", (t) => {
  const root = tmpRepo("net-git-anc");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const sub = join(repo, "sub");
  mkdirSync(join(repo, ".git", "refs"), { recursive: true });
  mkdirSync(join(repo, ".git", "objects"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(repo, "plain"), "x\n");
  writeFileSync(join(sub, "ok.ts"), "export const ok = 1;\n");

  assert.equal(hasSafeGitMetadata("\\\\0.0.0.0\\share\\repo"), false);
  assert.equal(hasSafeGitMetadata(repo), true);

  const dirOk = new Map<string, boolean>();
  for (const bad of ["", "a\0b", "\\\\0.0.0.0\\share\\a", resolve(repo, "a.ts"), "D:escape", "sub/D:escape", "sub/../escape"]) {
    assert.equal(hasRealAncestors(repo, bad, dirOk), false, bad);
  }
  assert.equal(hasRealAncestors(repo, "sub/ok.ts", dirOk), true);
  assert.equal(hasRealAncestors(repo, "sub/ok.ts", dirOk), true);
  assert.equal(hasRealAncestors(repo, "sub\\ok.ts", new Map(), "\\"), true);
  assert.equal(hasRealAncestors(repo, "plain\\ok.ts", new Map(), "/"), true);
  assert.equal(hasRealAncestors(repo, "plain/child.ts", dirOk), false);
  if (plantSymlink(t, join(root, "sym-target"), join(repo, "sym"), "dir")) {
    assert.equal(hasRealAncestors(repo, "sym/child.ts", dirOk), false);
  }

  writeFileSync(join(repo, ".git", "commondir"), "\\\\0.0.0.0\\share\\.git\n");
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(join(repo, ".git", "commondir"));
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\cfg", join(repo, ".git", "config"), "file")) {
    assert.equal(hasSafeGitMetadata(repo), false);
    rmSync(join(repo, ".git", "config"), { force: true });
  }
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\objinfo", join(repo, ".git", "objects", "info"), "dir")) {
    assert.equal(hasSafeGitMetadata(repo), false);
  }
  const wt = join(root, "wt");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: \\\\0.0.0.0\\share\\git\n");
  assert.equal(hasSafeGitMetadata(wt), false);
});

test("walkDir shallow and recursive reject tracked-file intermediate symlinks and symlinked .git", (t) => {
  const root = tmpRepo("net-walk-anc");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  const repo = join(root, "repo");
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(outside, "tracked.ts"), "export const secret = 1;\n");
  writeFileSync(join(repo, "keep.ts"), "export const keep = 1;\n");
  writeFileSync(join(repo, "sub", "tracked.ts"), "export const t = 1;\n");
  gitOk(repo, ["init", "-q"]);
  gitOk(repo, ["add", "keep.ts", "sub/tracked.ts"]);
  gitOk(repo, ["-c", "user.name=T", "-c", "user.email=t@e.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]);

  rmSync(join(repo, "sub"), { recursive: true, force: true });
  if (!plantSymlink(t, outside, join(repo, "sub"), "dir")) return;
  withFsProbes((_probed, allProbed) => {
    const shallow = walkDir(repo);
    const rec = walkDir(repo, undefined, { followSubmodules: true, followNestedRepos: true });
    assert.equal(shallow.some((p) => p.endsWith("keep.ts")), true);
    assert.equal(rec.some((p) => p.endsWith("keep.ts")), true);
    assert.equal(shallow.some((p) => p.endsWith("tracked.ts")), false);
    assert.equal(rec.some((p) => p.endsWith("tracked.ts")), false);
    assert.equal(allProbed.some((p) => p.startsWith(outside)), false);
  });

  const badRepo = join(root, "bad-git");
  mkdirSync(badRepo, { recursive: true });
  writeFileSync(join(badRepo, "ok.ts"), "export const ok = 1;\n");
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\git", join(badRepo, ".git"), "dir")) {
    assert.equal(hasSafeGitMetadata(badRepo), false);
    withFsProbes((_probed, allProbed) => {
      assert.equal(walkDir(badRepo).some((p) => p.endsWith("ok.ts")), true);
      assert.equal(allProbed.some((p) => p.includes("0.0.0.0")), false);
    });
  }
});

test("resolvePreservingRoot and verifyShareRealpath preserve UNC shares across separators", () => {
  assert.equal(normKey(resolvePreservingRoot("//host/share/sub/../repo")), "//host/share/repo");
  assert.equal(normKey(resolvePreservingRoot("\\\\?\\UNC\\host\\share\\a\\..\\b")), "//host/share/b");
  assert.equal(normKey(resolvePreservingRoot("//host/share")), "//host/share");
  assert.equal(resolvePreservingRoot("plain"), resolve("plain"));
  assert.equal(resolvePreservingRoot("//."), resolve("//."));

  const share = "//host/share";
  assert.equal(normKey(verifyShareRealpath("//HOST/Share/repo", share, "//host/share/repo")), "//HOST/Share/repo");
  assert.throws(() => verifyShareRealpath("//evil/share/a", share, "//host/share/a"), /refusing network symbolic link/);
  assert.equal(
    normKey(verifyShareRealpath("/host/share/repo", share, "//host/share/repo", () => "/host/share", "/")),
    "//host/share/repo",
  );
  assert.equal(
    normKey(verifyShareRealpath("/host/share/repo", share, "//host/share/repo", () => "/host/share/", "/")),
    "//host/share/repo",
  );
  assert.equal(
    normKey(verifyShareRealpath("/host/share", share, "//host/share", () => "/host/share", "/")),
    "//host/share",
  );
  assert.throws(
    () => verifyShareRealpath("/host/share2/repo", share, "//host/share/repo", () => "/host/share", "/"),
    /refusing network symbolic link/,
  );
  assert.throws(
    () => verifyShareRealpath("/etc/passwd", share, "//host/share/a", () => "/", "/"),
    /refusing network symbolic link/,
  );
  assert.throws(
    () => verifyShareRealpath("C:\\other\\repo", share, "//host/share/repo", () => "C:\\host\\share", "\\"),
    /refusing network symbolic link/,
  );
});

test("resolveInside and POSIX unmocked //tmp shares enforce same-share containment", (t) => {
  const root = tmpRepo("net-inside-share");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "sub.txt"), "hello\n");
  withUncShareMock(repo, {}, () => {
    const uncRepo = `${sep}${sep}host${sep}share${sep}repo`;
    assert.equal(normKey(resolveInside(uncRepo, "sub.txt")), "//host/share/repo/sub.txt");
    assert.equal(readFileInside(uncRepo, "sub.txt"), "hello\n");
    assert.equal(readFileInside(uncRepo, "//host/share/repo/sub.txt"), "hello\n");
    assert.throws(() => readFileInside(uncRepo, resolve(root, "outside.txt")), /refusing/);
  });

  if (sep === "/") {
    const posixTmp = mkdtempSync("/tmp/gg-b1-");
    t.after(() => rmSync(posixTmp, { recursive: true, force: true }));
    const realRepo = join(posixTmp, "repo");
    const emptyCargo = join(posixTmp, "empty_cargo");
    mkdirSync(realRepo, { recursive: true });
    mkdirSync(emptyCargo, { recursive: true });
    writeFileSync(join(realRepo, "Cargo.lock"), "[[package]]\nname = \"regdep\"\nversion = \"1.0.0\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n");
    gitOk(realRepo, ["init", "-q"]);
    const uncRepo = `//tmp/${basename(posixTmp)}/repo`;
    assert.equal(safeRealpathAllowSameShare(uncRepo), uncRepo);
    assert.equal(containedRealpath(`${uncRepo}/Cargo.lock`, uncRepo), `${uncRepo}/Cargo.lock`);
    assert.equal(writeFileInside(uncRepo, "sub/a.txt", "ok\n"), `${uncRepo}/sub/a.txt`);
    assert.equal(readFileInside(uncRepo, "sub/a.txt"), "ok\n");
    assert.equal(hasSafeGitMetadata(uncRepo), false);
    const res = resolveCrateSource({ crateName: "regdep", repo: uncRepo, cargoHome: emptyCargo });
    assert.equal(res.matches[0]?.status, "not_cached");
  }
});

test("sameShareParts and containedRelativeParts preserve POSIX case and literal backslashes", () => {
  assert.deepEqual(sameShareParts("//host/share/Case", "//host/share/Case/sub/f.ts", "/"), ["sub", "f.ts"]);
  assert.equal(sameShareParts("//host/share/Case", "//host/share/case/sub/f.ts", "/"), null);
  assert.deepEqual(sameShareParts("//host/share/Case", "//host/share/case/sub/f.ts", "\\"), ["sub", "f.ts"]);
  assert.deepEqual(sameShareParts("//host/share", "//host/share/a\\b/c", "/"), ["a\\b", "c"]);
  assert.deepEqual(sameShareParts("//host/share", "//host/share/a\\..\\evil", "/"), ["a\\..\\evil"]);
  assert.deepEqual(containedRelativeParts("//host/share/Case", "sub/a\\b", "/"), ["sub", "a\\b"]);
  assert.deepEqual(containedRelativeParts("/repo", "a\\b/c.ts", "/"), ["a\\b", "c.ts"]);
  assert.equal(containedRelativeParts("//host/share/a/b", "..", "/"), null);
  assert.equal(containedRelativeParts("//host/share/Case", "../other/x", "/"), null);
  assert.equal(containedRelativeParts("//host/share/Case", "../../x", "/"), null);
  assert.equal(containedRelativeParts("//host/share/Case", "D:escape", "\\"), null);
  assert.deepEqual(containedRelativeParts("//host/share/Case", "../case/ok.ts", "\\"), ["ok.ts"]);
  assert.equal(containedRelativeParts("//host/share/Case", "../other/x", "\\"), null);
  assert.equal(containedRelativeParts("smb://0.0.0.0/share/repo", "ok.txt", "/"), null);
  assert.deepEqual(containedRelativeParts("//host/share/Case", "sub/..", "/"), []);
  assert.equal(isNetworkPath(" //host/share/x"), true);
  assert.equal(parseUncShare(" //host/share/x"), null);
  assert.equal(splitUncPrefix(" //host/share/x"), null);
  assert.deepEqual(parseUncShare("//host/share/dir "), { share: "host/share", rest: ["dir "] });
  assert.deepEqual(splitUncPrefix("//host/share/dir ", "/"), { root: "//host/share", rest: ["dir "] });
  assert.deepEqual(splitUncPrefix("\\\\host\\share\\dir ", "\\"), { root: "\\\\host\\share", rest: ["dir "] });
  assert.deepEqual(splitUncPrefix("//host/share/dir "), { root: `${sep}${sep}host${sep}share`, rest: ["dir "] });
  assert.throws(() => safeRealpathAllowSameShare(" //host/share/x"), /refusing network path/);
});

test("resolveParentTarget enforces identical validated parent across POSIX case and literal backslashes", (t) => {
  const root = tmpRepo("net-parent-base");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => readFileInside(root, "."), /outside/);
  assert.throws(() => readFileInside(root, " //host/share/x"), /network path/);

  // Existing regular file in parent position must fail with refusing a non-directory, not ENOTDIR/EEXIST.
  writeFileSync(join(root, "plain.txt"), "x\n");
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(join(root, "nested", "inner.txt"), "y\n");
  assert.throws(() => writeFileInside(root, "plain.txt/leaf.txt", "bad"), /refusing a non-directory/);
  assert.throws(() => readFileInside(root, "plain.txt/leaf.txt"), /refusing a non-directory/);
  assert.throws(() => removeFileInside(root, "plain.txt/leaf.txt"), /refusing a non-directory/);
  assert.throws(() => writeFileInside(root, "nested/inner.txt/leaf.txt", "bad"), /refusing a non-directory/);
  assert.throws(() => readFileInside(root, "nested/inner.txt/leaf.txt"), /refusing a non-directory/);
  assert.throws(() => ensureDirInside(root, "plain.txt"), /refusing a non-directory/);
  if (plantSymlink(t, join(root, "plain.txt"), join(root, "link-file.txt"), "file")) {
    assert.throws(() => writeFileInside(root, "link-file.txt/leaf.txt", "bad"), /symlink/);
  }

  if (sep === "/") {
    const posixTmp = mkdtempSync("/tmp/gg-b1c-");
    t.after(() => rmSync(posixTmp, { recursive: true, force: true }));
    const repo = join(posixTmp, "repo");
    const outside = join(posixTmp, "outside");
    mkdirSync(join(repo, "Case"), { recursive: true });
    mkdirSync(join(repo, "back\\dir"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    if (plantSymlink(t, outside, join(repo, "case"), "dir") && plantSymlink(t, outside, join(repo, "back\\link"), "dir")) {
      const uncRepo = `//tmp/${basename(posixTmp)}/repo`;
      assert.throws(() => readFileInside(join(repo, "Case"), join(repo, "case", "secret.txt")), /outside/);
      assert.throws(() => readFileInside(`${uncRepo}/Case`, `${uncRepo}/case/secret.txt`), /network path/);
      assert.throws(() => readFileInside(repo, "case/secret.txt"), /symlink/);
      assert.throws(() => writeFileInside(repo, "back\\link/evil.txt", "bad"), /symlink/);
      assert.throws(() => readFileInside(uncRepo, `${uncRepo}/back\\link/secret.txt`), /symlink/);
      assert.equal(writeFileInside(repo, "back\\dir/leaf\\name.txt", "bs\n"), join(repo, "back\\dir", "leaf\\name.txt"));
      assert.equal(readFileInside(repo, "back\\dir/leaf\\name.txt"), "bs\n");
      assert.equal(writeFileInside(uncRepo, `${uncRepo}/back\\dir/unc\\leaf.txt`, "ubs\n"), `${uncRepo}/back\\dir/unc\\leaf.txt`);
      assert.equal(readFileInside(uncRepo, "back\\dir/unc\\leaf.txt"), "ubs\n");
    }

    mkdirSync(join(repo, "dir "), { recursive: true });
    writeFileSync(join(repo, "dir ", "ok.txt"), "spaced\n");
    writeFileSync(join(outside, "ok.txt"), "outside\n");
    if (plantSymlink(t, outside, join(repo, "dir"), "dir")) {
      const uncRepo = `//tmp/${basename(posixTmp)}/repo`;
      assert.equal(resolveInside(repo, "dir /ok.txt"), join(repo, "dir ", "ok.txt"));
      assert.equal(readFileInside(repo, "dir /ok.txt"), "spaced\n");
      assert.equal(writeFileInside(repo, "dir /w.txt", "w\n"), join(repo, "dir ", "w.txt"));
      assert.throws(() => readFileInside(repo, "dir/ok.txt"), /symlink/);
      assert.equal(resolveInside(uncRepo, "dir /ok.txt"), `${uncRepo}/dir /ok.txt`);
      assert.equal(readFileInside(uncRepo, `${uncRepo}/dir /ok.txt`), "spaced\n");
      assert.equal(writeFileInside(uncRepo, "dir /uw.txt", "uw\n"), `${uncRepo}/dir /uw.txt`);
      assert.equal(safeRealpathAllowSameShare(`${uncRepo}/dir `), `${uncRepo}/dir `);
      assert.equal(safeRealpathAllowSameShare(`${uncRepo}/dir /ok.txt`), `${uncRepo}/dir /ok.txt`);
      assert.throws(() => safeRealpathAllowSameShare(`${uncRepo}/dir/ok.txt`), /network symbolic link/);
    }
  }
});
