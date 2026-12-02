/**
 * Security boundary tests for UNC and network paths (`R6396`): path parsing,
 * safe-fs containment, symlink chain resolution, deploy extraction and crate-source.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { constants, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, relative, sep, win32 } from "node:path";
import { tmpRepo, viaShare } from "./helpers.js";
import { assertNoUncProbes, NETWORK_SAMPLES, plantSymlink, withFsProbes } from "./network-paths-fixtures.js";
import { isNetworkPath, isSameShareTarget, containedRelativeParts } from "../src/util/paths.js";
import {
  copyFileInside,
  linkLeavingRoot,
  readCommonGitDir,
  readFileInside,
  readGitDirPointer,
  readOpenFlags,
  removeFileInside,
  resolveInside,
  resolveInsideReal,
  safeRealpath,
  splitSteps,
  streamFileInside,
  writeFileInside,
} from "../src/util/safe-fs.js";
import { canonicalWalkRoot, walkDir } from "../src/ingest/fs.js";
import { extractDeploy, under } from "../src/graph/deploy.js";
import { containedRealpath, resolveWorkspaceVersion } from "../src/graph/crate-source-fs.js";
import { resolveCrateSource } from "../src/graph/crate-source.js";
import { indexFreshness } from "../src/context/check.js";
import { fileReader } from "../src/blast/evidence.js";

test("safe-fs parses UNC share targets and containment cleanly", (t) => {
  const repo = tmpRepo("net-safefs-parse");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  assert.equal(isNetworkPath("\\\\?\\C:\\repo\\a.ts"), false);
  assert.equal(isNetworkPath("\\\\?\\C:"), false);
  assert.equal(isNetworkPath("file:///tmp/a.ts"), false);
  assert.equal(isNetworkPath("src/a.ts"), false);
  assert.equal(isSameShareTarget("//0.0.0.0/share/./repo", "//0.0.0.0/share/repo/ok.txt"), true);
  assert.equal(isSameShareTarget("\\\\?\\UNC\\0.0.0.0\\share\\repo", "//0.0.0.0/share/repo/ok.txt"), true);
  assert.equal(isSameShareTarget("//0.0.0.0/share/repo", "//0.0.0.0/share/repo/../../other/ok.txt"), false);
  assert.equal(isSameShareTarget("//0.0.0.0/share/repo", "//0.0.0.0/share/repo/sub/.."), true);
  assert.equal(isSameShareTarget("//0.0.0.0/share/repo", "//0.0.0.0/share/repo/.."), false);
  assert.equal(isSameShareTarget("//0.0.0.0/share/repo", "//0.0.0.0/share/.."), false);
  assert.equal(isSameShareTarget("smb://0.0.0.0/share/repo", "smb://0.0.0.0/share/repo/ok.txt"), false);
  assert.equal(isSameShareTarget("\\\\?\\C:\\repo", "\\\\?\\C:\\repo\\ok.txt"), false);
  assert.equal(isSameShareTarget("\\\\.\\pipe\\x", "\\\\.\\pipe\\x\\y"), false);
  assert.equal(isSameShareTarget("///server/share", "///server/share/ok.txt"), false);
  assert.equal(isSameShareTarget("//server//share", "//server//share/ok.txt"), false);
  assert.equal(isSameShareTarget("//server/.", "//server/./ok.txt"), false);
  assert.equal(isSameShareTarget("//server/..", "//server/../ok.txt"), false);
  assert.equal(isSameShareTarget("//server/share", "//../share/ok.txt"), false);
  assert.equal(isSameShareTarget("//server/share", "\\\\?\\UNC\\..\\share\\ok.txt"), false);
  assert.equal(containedRelativeParts("", "a.ts"), null);
  assert.equal(containedRelativeParts(repo, "a\0b.ts"), null);
  assert.equal(containedRelativeParts("//0.0.0.0/share/repo", "/etc/passwd"), null);
  assert.equal(containedRelativeParts("//0.0.0.0/share/repo", "//0.0.0.0/share/repo/../../evil.ts"), null);
  assert.deepEqual(containedRelativeParts("\\\\?\\UNC\\0.0.0.0\\share\\repo", "//0.0.0.0/share/repo/ok.txt"), ["ok.txt"]);
  assert.deepEqual(containedRelativeParts("//0.0.0.0/share/repo", "\\\\?\\UNC\\0.0.0.0\\share\\repo\\ok.txt"), ["ok.txt"]);
  assert.deepEqual(containedRelativeParts("\\\\?\\UNC\\0.0.0.0\\share\\repo", "ok.txt"), ["ok.txt"]);
  assert.equal(containedRelativeParts("\\\\?\\UNC\\0.0.0.0\\share\\repo", "../../evil.txt"), null);
  assert.deepEqual(containedRelativeParts("\\\\?\\C:\\repo", "ok.txt"), ["ok.txt"]);
  assert.equal(resolveInsideReal(join(repo, "missing"), realpathSync(repo), join(repo, "missing")), null);
});

test("safe-fs refuses UNC, mixed-slash, device and network-URL targets", (t) => {
  const repo = tmpRepo("net-safefs");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const sample of NETWORK_SAMPLES) {
    assert.equal(isNetworkPath(sample), true, `isNetworkPath: ${sample}`);
    assert.throws(() => resolveInside(repo, sample), /network path/i, `resolveInside: ${sample}`);
    assert.throws(() => readFileInside(repo, sample), /network path/i, `readFileInside: ${sample}`);
    assert.throws(() => writeFileInside(repo, sample, "x"), /network path/i, `writeFileInside: ${sample}`);
    assert.throws(() => streamFileInside(repo, sample, () => {}), /network path/i, `streamFileInside: ${sample}`);
    assert.throws(() => copyFileInside(repo, join(repo, "ok.txt"), sample), /network path/i, `copyFileInside: ${sample}`);
    assert.throws(() => removeFileInside(repo, sample), /network path/i, `removeFileInside: ${sample}`);
  }
  writeFileSync(join(repo, "ok.txt"), "ok\n");
  const shared = viaShare(repo);
  if (shared) {
    assert.equal(readFileInside(shared, join(shared, "ok.txt")), "ok\n");
    assert.equal(readFileInside(`\\\\?\\UNC\\${shared.slice(2)}`, join(shared, "ok.txt")), "ok\n");
  }
});

test("linkLeavingRoot and canonicalWalkRoot refuse multi-hop and intermediate-dir UNC symlinks", (t) => {
  const repo = tmpRepo("net-symlinks");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(linkLeavingRoot(repo, "../outside.ts"), null);
  assert.equal(linkLeavingRoot(repo, "\\\\0.0.0.0\\share\\evil.ts"), null);
  assert.equal(linkLeavingRoot(join(repo, "no-such-root"), "a.ts"), null);
  const link = join(repo, "share-link");
  if (!plantSymlink(t, "\\\\0.0.0.0\\share\\evil", link, "dir")) return;
  assert.equal(linkLeavingRoot(repo, join("share-link", "a.ts")), link);
  assert.throws(() => canonicalWalkRoot(link), /network symbolic link/i);
  const hop2 = join(repo, "hop2");
  const hop1 = join(repo, "hop1");
  if (!plantSymlink(t, "\\\\0.0.0.0\\share\\evil", hop2, "dir")) return;
  if (!plantSymlink(t, "hop2", hop1, "dir")) return;
  assert.equal(linkLeavingRoot(repo, join("hop1", "a.ts")), hop1);
  assert.throws(() => canonicalWalkRoot(hop1), /network symbolic link/i);
  const viaSub = join(repo, "via-sub");
  if (!plantSymlink(t, join("share-link", "target"), viaSub, "dir")) return;
  assert.equal(linkLeavingRoot(repo, join("via-sub", "a.ts")), viaSub);
  assert.throws(() => canonicalWalkRoot(viaSub), /network symbolic link/i);
  assert.throws(() => canonicalWalkRoot(join(repo, "share-link", "target")), /network symbolic link/i);
});

test("canonicalWalkRoot handles local dot/parent links, loops, and broken links", (t) => {
  const repo = tmpRepo("net-local-symlinks");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const realDir = join(repo, "real-dir");
  const regular = join(repo, "regular.txt");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(regular, "x\n");
  const dotLink = join(repo, "dot-link");
  const parentLink = join(repo, "parent-link");
  const fileLink = join(repo, "file-link");
  const missingLink = join(repo, "broken-link");
  const cycA = join(repo, "cyc-a");
  const cycB = join(repo, "cyc-b");
  if (!plantSymlink(t, "./real-dir", dotLink, "dir")) return;
  if (!plantSymlink(t, "real-dir/../real-dir", parentLink, "dir")) return;
  if (!plantSymlink(t, regular, fileLink, "file")) return;
  if (!plantSymlink(t, join(repo, "does-not-exist"), missingLink, "dir")) return;
  if (!plantSymlink(t, cycB, cycA, "dir")) return;
  if (!plantSymlink(t, cycA, cycB, "dir")) return;

  assert.equal(canonicalWalkRoot(dotLink), realpathSync(realDir));
  assert.equal(canonicalWalkRoot(parentLink), realpathSync(realDir));
  assert.equal(canonicalWalkRoot(fileLink), fileLink);
  assert.equal(canonicalWalkRoot(join(repo, "absent-dir")), join(repo, "absent-dir"));
  assert.throws(() => canonicalWalkRoot(missingLink), /broken symbolic link/i);
  assert.throws(() => canonicalWalkRoot(cycA), /symbolic link loop/i);
  assert.equal(linkLeavingRoot(repo, "dot-link"), null);
  assert.equal(linkLeavingRoot(repo, "cyc-a"), cycA);
});

test("safeRealpath, canonicalWalkRoot and walkDir refuse direct network paths, unc_sym/.. and broken dir links", (t) => {
  const repo = tmpRepo("net-walkroot");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const realDir = join(repo, "real-dir");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, "ok.ts"), "export const ok = 1;\n");

  for (const sample of [...NETWORK_SAMPLES, "\\\\0.0.0.0\\share", "//0.0.0.0/share"]) {
    assert.throws(() => safeRealpath(sample), /network path/i, `safeRealpath: ${sample}`);
    assert.throws(() => safeRealpath(sample, true), /network path/i, `safeRealpath(leaf): ${sample}`);
    assert.throws(() => canonicalWalkRoot(sample), /network path/i, `canonicalWalkRoot: ${sample}`);
    assert.throws(() => walkDir(sample), /network path/i, `walkDir: ${sample}`);
  }
  assert.throws(() => safeRealpath(join(repo, "absent-dir")), /ENOENT|broken symbolic link/i);
  const rawAbsentDot = `${repo}${sep}absent-dir${sep}..${sep}real-dir`;
  assert.throws(() => canonicalWalkRoot(rawAbsentDot), /ENOENT|broken symbolic link/i);
  assert.ok(safeRealpath(relative(process.cwd(), realDir)).endsWith("real-dir"));

  if (plantSymlink(t, "\\\\0.0.0.0\\share\\evil", join(repo, "unc-sym"), "dir")) {
    const rawUncDot = `${repo}${sep}unc-sym${sep}..${sep}real-dir`;
    assert.throws(() => safeRealpath(rawUncDot), /network symbolic link/i);
    assert.throws(() => canonicalWalkRoot(rawUncDot), /network symbolic link/i);
    assert.throws(() => walkDir(rawUncDot), /network symbolic link/i);
    if (plantSymlink(t, "unc-sym/../real-dir", join(repo, "via-dotdot"), "dir")) {
      assert.throws(() => safeRealpath(join(repo, "via-dotdot")), /network symbolic link/i);
      assert.throws(() => canonicalWalkRoot(join(repo, "via-dotdot")), /network symbolic link/i);
    }
  }
  if (plantSymlink(t, join(repo, "missing-dir"), join(repo, "broken-dir"), "dir")) {
    assert.throws(() => canonicalWalkRoot(join(repo, "broken-dir", "target")), /broken symbolic link/i);
  }
  if (sep === "/") {
    const slashDir = join(repo, "dir\\with\\bs");
    mkdirSync(slashDir, { recursive: true });
    if (plantSymlink(t, "dir\\with\\bs", join(repo, "bs-link"), "dir")) {
      assert.equal(safeRealpath(join(repo, "bs-link")), realpathSync(slashDir));
    }
  }
});

test("deploy under() and extractDeploy reject UNC, mixed-slash, device, drive and ./UNC escapes", () => {
  for (const sample of [
    ...NETWORK_SAMPLES,
    "./\\\\0.0.0.0\\share\\evil",
    "sub/../../\\\\0.0.0.0\\share\\evil",
    "x/..\\..\\\\0.0.0.0\\share\\evil",
    "x/../smb://0.0.0.0/share/evil",
    "x/../../C:\\Windows\\System32",
    "a\0b",
    "C:\\Windows\\System32\\drivers\\etc\\hosts",
    "\\Windows\\System32",
    "..//server/share",
    ".//server/share",
    "sub/\\/0.0.0.0/share",
  ]) {
    assert.equal(under(".", sample), null, `under(., ${JSON.stringify(sample)})`);
    assert.equal(under("deploy", sample), null, `under(deploy, ${JSON.stringify(sample)})`);
    assert.equal(under("deploy/sub", sample), null, `under(deploy/sub, ${JSON.stringify(sample)})`);
  }
  assert.equal(under(".", "."), ".");
  assert.equal(under(".", "sub//0.0.0.0/share"), "sub/0.0.0.0/share");

  const docker = extractDeploy(
    "Dockerfile",
    "FROM alpine\nCOPY \\\\0.0.0.0\\share\\payload /app/\nCOPY ./src/ok.ts /app/\n",
    "dockerfile",
  );
  assert.deepEqual(docker.refs.filter((r) => r.to === "copy").map((r) => r.src), ["src/ok.ts"]);

  const compose = extractDeploy(
    "docker-compose.yml",
    [
      "services:",
      "  app:",
      "    build:",
      "      context: \\\\0.0.0.0\\share\\ctx",
      "    volumes:",
      "      - ./\\\\0.0.0.0\\share:/data",
      "      - C:\\Windows:/win",
    ].join("\n"),
    "compose",
  );
  assert.equal(compose.refs.some((r) => r.to === "mount" || r.to === "build"), false);
});

test("indexFreshness refuses outside and network paths", (t) => {
  const root = tmpRepo("net-context");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const contextDir = join(repo, "graft");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
  writeFileSync(join(root, "outside.ts"), "secret\n");
  const writeMan = (files: Array<{ path: string; hash: string }>) =>
    writeFileSync(join(contextDir, "manifest.json"), JSON.stringify({ version: 1, model: "t", repoDigest: "0", files, nodes: [] }));

  writeMan([
    { path: "src/ok.ts", hash: "a" },
    { path: ".", hash: "dot" },
    { path: "missing.ts", hash: "m" },
    { path: "../outside.ts", hash: "b" },
    { path: "\\\\0.0.0.0\\share\\evil.ts", hash: "c" },
  ]);
  assert.deepEqual(indexFreshness(repo, { contextDir }), { missing: 4, total: 5 });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\evil", join(repo, "symdir"), "dir")) {
    writeMan([{ path: "src/ok.ts", hash: "a" }, { path: "symdir/evil.ts", hash: "s" }]);
    assert.deepEqual(indexFreshness(repo, { contextDir }), { missing: 1, total: 2 });
  }
});

test("fileReader refuses outside and network paths", (t) => {
  const root = tmpRepo("net-filereader");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
  writeFileSync(join(root, "outside.ts"), "secret\n");
  const read = fileReader(repo);
  assert.deepEqual(read("src/ok.ts"), ["export const ok = 1;", ""]);
  assert.equal(read("../outside.ts"), null);
  assert.equal(read("\\\\0.0.0.0\\share\\evil.ts"), null);
  assert.equal(read("//0.0.0.0/share/evil.ts"), null);
});

test("crate-source refuses explicit UNC lockfile and UNC gitdir pointer", (t) => {
  const root = tmpRepo("net-cratesource");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, "Cargo.lock"),
    '[[package]]\nname = "dep"\nversion = "1.0.0"\nsource = "git+https://github.com/example/dep#0123456789abcdef0123456789abcdef01234567"\n',
  );
  const cargoHome = join(root, "cargo");
  const revDir = join(cargoHome, "git", "checkouts", "dep-abc", "0123456");
  mkdirSync(revDir, { recursive: true });
  writeFileSync(join(revDir, ".git"), "gitdir: \\\\0.0.0.0\\share\\dep\\.git\n");

  assert.equal(containedRealpath("\\\\0.0.0.0\\share\\Cargo.lock", repo), null);
  writeFileSync(join(repo, "Cargo.toml"), '[package]\nname = "dep"\n');
  assert.equal(containedRealpath(join(repo, "Cargo.toml", "Cargo.lock"), repo), null);
  assert.equal(containedRealpath(join(repo, "symdir", "Cargo.lock"), repo), null);
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\sub", join(repo, "symdir"), "dir")) {
    assert.equal(containedRealpath(join(repo, "symdir", "Cargo.lock"), repo), null);
  }
  const headRepo = join(root, "head-sym");
  mkdirSync(join(headRepo, ".git", "refs", "heads"), { recursive: true });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\refs", join(headRepo, ".git", "refs", "heads", "symdir"), "dir")) {
    assert.equal(
      containedRealpath(join(headRepo, ".git", "refs", "heads", "symdir", "main"), join(headRepo, ".git")),
      null,
    );
  }
  if (plantSymlink(t, join(repo, "Cargo.lock"), join(repo, "leaf-link.lock"), "file")) {
    assert.equal(containedRealpath(join(repo, "leaf-link.lock"), repo), null);
  }
  assert.throws(
    () => resolveCrateSource({ crateName: "dep", repo, cargoHome, lockfile: "\\\\0.0.0.0\\share\\Cargo.lock" }),
    /escapes repository root/,
  );

  const report = resolveCrateSource({ crateName: "dep", repo, cargoHome });
  assert.equal(report.matches[0]?.status, "not_cached");
});

test("isSameShareTarget handles UNC edge cases and long .. sequences in linear time", () => {
  assert.equal(isSameShareTarget("\\\\?\\unc\\HOST\\SHARE", "//host/share"), true);
  assert.equal(isSameShareTarget("\\\\?\\unc\\HOST\\SHARE", "//host/share/sub"), true);
  assert.equal(isSameShareTarget("\\\\?\\UnC/Host\\Share/a\\./b/../c//", "//host/share/a/c/d"), true);
  assert.equal(isSameShareTarget("//host/share/a", "//host/share"), false);
  assert.equal(isSameShareTarget("/\\host/share", "\\/host/share/ok.txt"), true);
  assert.equal(isSameShareTarget("//.hidden/share", "//.hidden/share/ok.txt"), true);
  assert.equal(isSameShareTarget("//?host/share", "//?host/share/ok.txt"), true);

  for (const bad of [
    "", "//", "/server/share", "//./pipe", "\\\\.\\pipe\\evil", "\\\\?\\C:\\x",
    "\\\\?\\UNC", "\\\\?\\UNC\\", "\\\\?\\UNC\\host", "\\\\?\\UNC\\host\\",
    "\\\\?\\UNC\\\\share", "\\\\?\\UNC\\host\\\\share", "\\\\?\\UNCa\\share",
    "\\\\server\\\\share", "///server/share", "///.", "///.hidden/share", "//server", "//server/", "//../share",
  ]) {
    assert.equal(isSameShareTarget(bad, bad), false, `self: ${JSON.stringify(bad)}`);
    assert.equal(isSameShareTarget("//server/share", bad), false, `target: ${JSON.stringify(bad)}`);
  }

  const start = performance.now();
  assert.equal(isSameShareTarget("//0.0.0.0/share", `//0.0.0.0/share/${"../".repeat(5_000)}a\nx`), false);
  assert.equal(isSameShareTarget("//0.0.0.0/share", `\\\\?\\UNC\\0.0.0.0\\share\\${"..\\".repeat(5_000)}a\nx`), false);
  assert.equal(isSameShareTarget("//0.0.0.0/share", `//0.0.0.0/share/${"a/../".repeat(5_000)}ok`), true);
  assert.equal(isSameShareTarget("//0.0.0.0/share", `\\\\?\\UNC\\0.0.0.0\\share\\${"a\\..\\".repeat(5_000)}ok`), true);
  assert.equal(isSameShareTarget("//0.0.0.0/share", `//0.0.0.0/share/${"..".repeat(5_000)}/\nx`), true);
  assert.ok(performance.now() - start < 1_000);
});

test("safe-fs covers UNC segment mismatch, splitSteps roots and readOpenFlags", () => {
  assert.equal(containedRelativeParts("//0.0.0.0/share/a", "//0.0.0.0/share/b/x"), null);
  assert.deepEqual(containedRelativeParts("//0.0.0.0/share/A", "//0.0.0.0/share/a/x", "\\"), ["x"]);
  assert.equal(containedRelativeParts("//0.0.0.0/share/A", "//0.0.0.0/share/a/x", "/"), null);
  assert.equal(readOpenFlags({ O_NOFOLLOW: 4 }), constants.O_RDONLY | 4);
  assert.equal(readOpenFlags({}), constants.O_RDONLY);

  const expectedAnchor = splitSteps(win32.resolve("C:"), undefined, win32);
  assert.deepEqual(splitSteps("C:sub\\a", undefined, win32), {
    root: expectedAnchor.root,
    parts: [...expectedAnchor.parts, "sub", "a"],
  });
  assert.deepEqual(splitSteps("\\sub\\a", "D:\\repo", win32), { root: "D:\\", parts: ["sub", "a"] });
  assert.deepEqual(splitSteps("/sub/a", undefined, win32), { root: win32.parse(process.cwd()).root, parts: ["sub", "a"] });
  assert.deepEqual(splitSteps("\\\\?\\C:", undefined, win32), { root: "\\\\?\\C:\\", parts: [] });
  assert.deepEqual(splitSteps("sub/a", "/repo", posix), { root: null, parts: ["sub", "a"] });
  assert.deepEqual(splitSteps("/a/b", undefined, posix), { root: "/", parts: ["a", "b"] });
});

test("safeRealpath, resolveInsideReal and git metadata readers handle cwd network guards and edge cases", (t) => {
  const root = tmpRepo("net-safefs-cov");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const subA = join(root, "sub-a");
  const subB = join(root, "sub-b");
  const inside = join(subA, "inside.txt");
  mkdirSync(subA, { recursive: true });
  mkdirSync(subB, { recursive: true });
  writeFileSync(inside, "ok\n");
  assert.equal(resolveInsideReal(subA, realpathSync(subA), inside), realpathSync(inside));
  assert.equal(resolveInsideReal(subA, realpathSync(subB), inside), null);
  if (sep === "/") {
    assert.throws(() => safeRealpath("/x/../??/UNC/0.0.0.0/share"), /refusing network path/i);
  }

  let cwdCalls = 0;
  const prevDriveZ = process.env["=Z:"];
  delete process.env["=Z:"];
  const cwdMock = mock.method(process, "cwd", () => {
    cwdCalls++;
    return cwdCalls <= 2 || cwdCalls === 3 ? root : "\\\\0.0.0.0\\share";
  });
  try {
    assert.equal(safeRealpath(join("sub-a", "inside.txt")), realpathSync(inside));
    assert.throws(() => safeRealpath("rel"), /refusing network path/i);
    assert.throws(() => safeRealpath("rel"), /refusing network path/i);
    assert.throws(() => splitSteps("Z:foo", undefined, win32), /unanchored drive path/i);
  } finally {
    cwdMock.mock.restore();
    if (prevDriveZ !== undefined) process.env["=Z:"] = prevDriveZ;
  }

  const bigGit = join(root, "big.git");
  writeFileSync(bigGit, "x".repeat(5000));
  assert.equal(readGitDirPointer(join(root, "missing.git"), root), null);
  assert.equal(readGitDirPointer(bigGit, root), null);

  const emptyCommonDir = join(root, "empty-common");
  const noCommonDir = join(root, "no-common");
  mkdirSync(emptyCommonDir, { recursive: true });
  mkdirSync(noCommonDir, { recursive: true });
  writeFileSync(join(emptyCommonDir, "commondir"), "   \n");
  assert.equal(readCommonGitDir(emptyCommonDir, false), realpathSync(emptyCommonDir));
  assert.equal(readCommonGitDir(emptyCommonDir, true), null);
  assert.equal(readCommonGitDir(noCommonDir, false), realpathSync(noCommonDir));
  assert.equal(readCommonGitDir(noCommonDir, true), null);
});

test("resolveInsideReal enforces allowLeafSymlink and realRoot containment on leaf symlinks", (t) => {
  const root = tmpRepo("net-safefs-leaf");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = join(root, "sub");
  const inside = join(sub, "inside.txt");
  const outside = join(root, "outside.txt");
  mkdirSync(sub, { recursive: true });
  writeFileSync(inside, "ok\n");
  writeFileSync(outside, "out\n");

  const linkIn = join(sub, "leaf-in.txt");
  if (plantSymlink(t, inside, linkIn, "file")) {
    assert.equal(resolveInsideReal(sub, realpathSync(sub), linkIn, false), null);
    assert.equal(resolveInsideReal(sub, realpathSync(sub), linkIn, true), realpathSync(inside));
  }
  const linkOut = join(sub, "leaf-out.txt");
  if (plantSymlink(t, outside, linkOut, "file")) {
    assert.equal(resolveInsideReal(sub, realpathSync(sub), linkOut, true), null);
  }
});

test("containedRealpath and resolveCrateSource reject UNC boundaries and symlinked cache roots without probes", (t) => {
  const root = tmpRepo("net-cratesource-s5");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const cargoHome = join(root, "cargo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(cargoHome, "registry"), { recursive: true });
  mkdirSync(join(cargoHome, "git"), { recursive: true });
  writeFileSync(
    join(repo, "Cargo.lock"),
    '[[package]]\nname = "rdep"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n[[package]]\nname = "gdep"\nversion = "1.0.0"\nsource = "git+https://github.com/example/gdep#0123456789abcdef0123456789abcdef01234567"\n',
  );

  withFsProbes((_probed, allProbed) => {
    assert.equal(containedRealpath("\\\\0.0.0.0\\share\\Cargo.lock", "\\\\0.0.0.1\\share"), null);
    assert.equal(containedRealpath("smb://0.0.0.0/share/Cargo.lock", "smb://0.0.0.0/share"), null);
    assert.equal(containedRealpath("Cargo.lock", "//0.0.0.0/share/repo"), null);
    assert.equal(resolveWorkspaceVersion(join(repo, "sub"), "\\\\0.0.0.1\\share"), null);
    assert.equal(resolveWorkspaceVersion(root, repo), null);
    assert.equal(resolveWorkspaceVersion(join(root, "missing-bound", "sub"), join(root, "missing-bound")), null);
    assert.throws(() => resolveCrateSource({ crateName: "rdep", repo, cargoHome, lockfile: "//0.0.0.0/share/Cargo.lock" }), /escapes repository root/);
    assertNoUncProbes(allProbed);
  });
  if (sep === "/") assert.equal(containedRealpath("//0.0.0.0/share/missing/Cargo.lock", "//0.0.0.0/share/missing"), null);
  const shared = viaShare(repo);
  if (shared) {
    assert.equal(containedRealpath(join(shared, "Cargo.lock"), shared), realpathSync(join(shared, "Cargo.lock")));
    assert.equal(resolveWorkspaceVersion(shared, shared), null);
  }

  if (
    plantSymlink(t, "\\\\0.0.0.0\\share\\reg", join(cargoHome, "registry", "src"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\git", join(cargoHome, "git", "checkouts"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\repo", join(root, "unc-repo"), "dir")
  ) {
    withFsProbes((_probed, allProbed) => {
      assert.equal(containedRealpath(join(cargoHome, "registry", "src", "x"), join(cargoHome, "registry", "src")), null);
      assert.equal(resolveCrateSource({ crateName: "rdep", repo, cargoHome }).matches[0]?.status, "not_cached");
      assert.equal(resolveCrateSource({ crateName: "gdep", repo, cargoHome }).matches[0]?.status, "not_cached");
      assert.throws(() => resolveCrateSource({ crateName: "rdep", repo: join(root, "unc-repo"), cargoHome }), /network symbolic link/i);
      assertNoUncProbes(allProbed);
    });
  }
});
