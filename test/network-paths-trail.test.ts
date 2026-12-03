/**
 * Security boundary tests for UNC/symlinked `.trail`, `.claude`, `graft`,
 * `mapDirFor`, `contextDirFor`, `repoWiredForTrail` and `seedGraph` (`R6396`).
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpRepo } from "./helpers.js";
import { assertNoUncProbes, NETWORK_SAMPLES, plantSymlink, withFsProbes, workflowSkill } from "./network-paths-fixtures.js";
import { repoWiredForTrail } from "../src/brand.js";
import { mapDirFor } from "../src/context/map-dir.js";
import { contextDirFor } from "../src/context/node-file.js";
import { mainWorktreeRoot, seedGraph } from "../src/graph/seed.js";
import { canonicalWalkRoot, walkDir } from "../src/ingest/fs.js";
import { checkoutRoot } from "../src/notes/home.js";
import { branchGone, gitOf, refOid, repoBranches } from "../src/skills/anchors-git.js";
import { headBranch, wideGone } from "../src/skills/anchors-wide.js";
import { existsInside, hasGitEntry, resolveInsideReal, safeRealpath } from "../src/util/safe-fs.js";

function setupTrailWorktree(root: string, name: string): { main: string; wt: string } {
  const main = join(root, `${name}-main`);
  const wt = join(root, `${name}-wt`);
  const gitdir = join(main, ".git", "worktrees", "w");
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`);
  return { main, wt };
}

test("seedGraph and hasGitEntry refuse UNC targets without probing existsSync", (t) => {
  const root = tmpRepo("net-seed");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(hasGitEntry(""), false);
  assert.equal(hasGitEntry("\\\\0.0.0.0\\share"), false);
  assert.equal(hasGitEntry(join(root, "missing")), false);
  const realDir = join(root, "real");
  mkdirSync(join(realDir, ".git"), { recursive: true });
  assert.equal(hasGitEntry(realDir), true);

  withFsProbes((probed) => {
    for (const net of [...NETWORK_SAMPLES, "\\\\0.0.0.0\\share\\repo"]) {
      assert.deepEqual(seedGraph(net), { seeded: false });
    }
    assertNoUncProbes(probed);
    const symGraft = join(root, "sym-graft-repo");
    mkdirSync(join(symGraft, ".git"), { recursive: true });
    if (plantSymlink(t, "\\\\0.0.0.0\\share\\graft", join(symGraft, "graft"), "dir")) {
      assert.deepEqual(seedGraph(symGraft), { seeded: false });
    }
    const symRoot = join(root, "sym-root");
    if (plantSymlink(t, "\\\\0.0.0.0\\share\\repo", symRoot, "dir")) {
      assert.deepEqual(seedGraph(symRoot), { seeded: false });
    }
    assertNoUncProbes(probed);
  });
});

test("mapDirFor, contextDirFor, repoWiredForTrail and seedGraph reject symlinked .trail, .claude and graft without UNC probes", (t) => {
  const root = tmpRepo("net-trail-syms");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(existsInside("", "x"), false);
  assert.equal(repoWiredForTrail(""), false);
  assert.equal(mapDirFor(""), "graft");

  const symRoot = join(root, "sym-root");
  const symDirs = join(root, "sym-dirs");
  const symClaude = join(root, "sym-claude");
  const symLeaf = join(root, "sym-leaf");
  mkdirSync(join(symDirs, ".git"), { recursive: true });
  mkdirSync(join(symClaude, ".git"), { recursive: true });
  mkdirSync(join(symLeaf, ".claude"), { recursive: true });
  mkdirSync(join(symLeaf, ".trail", "learnings"), { recursive: true });
  const ok =
    plantSymlink(t, "\\\\0.0.0.0\\share\\repo", symRoot, "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\trail", join(symDirs, ".trail"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\claude", join(symClaude, ".claude"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\graft", join(symClaude, "graft"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\settings.json", join(symLeaf, ".claude", "settings.json"), "file") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\cache", join(symLeaf, ".trail", "cache"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\graft", join(symLeaf, "graft"), "dir");
  if (!ok) return;

  withFsProbes((probed) => {
    for (const dir of [...NETWORK_SAMPLES, symRoot]) {
      assert.equal(repoWiredForTrail(dir), false);
      assert.equal(mapDirFor(dir), join(dir, "graft"));
    }
    assert.equal(repoWiredForTrail(symDirs), false);
    assert.equal(contextDirFor(symDirs), join(symDirs, ".trail", "cache"));
    assert.deepEqual(seedGraph(symDirs), { seeded: false });
    assert.equal(repoWiredForTrail(symClaude), false);
    assert.equal(contextDirFor(symClaude), join(symClaude, "graft"));
    assert.deepEqual(seedGraph(symClaude), { seeded: false });
    assert.equal(repoWiredForTrail(symLeaf), false);
    assert.equal(mapDirFor(symLeaf), join(symLeaf, ".trail", "cache"));
    assert.deepEqual(seedGraph(symLeaf), { seeded: false });
    assertNoUncProbes(probed);
    assert.equal(probed.some((p) => /[\\/](\.trail|\.claude|graft)([\\/]|$)/.test(p)), false, `unexpected probes: ${JSON.stringify(probed)}`);
  });
});

test("seedGraph refuses worktrees whose .trail or .trail/cache is a UNC symlink even when .claude/settings.json wires trail", (t) => {
  const root = tmpRepo("net-trail-wt");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { main: m1, wt: wt1 } = setupTrailWorktree(root, "wt-sym");
  const { main: m2, wt: wt2 } = setupTrailWorktree(root, "main-sym");
  for (const d of [wt1, m2]) {
    mkdirSync(join(d, ".claude"), { recursive: true });
    writeFileSync(join(d, ".claude", "settings.json"), '{"hooks":"trail-hooks.cjs"}');
  }
  mkdirSync(join(wt1, "graft"), { recursive: true });
  writeFileSync(join(wt1, "graft", "INDEX.md"), "# old\n");
  mkdirSync(join(wt1, ".trail"), { recursive: true });
  mkdirSync(join(m1, "graft", ".graph"), { recursive: true });
  writeFileSync(join(m1, "graft", ".graph", "wiring.json"), '{"version":1,"nodes":[],"edges":[],"meta":{}}');

  const ok =
    plantSymlink(t, "\\\\0.0.0.0\\share\\cache", join(wt1, ".trail", "cache"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\trail", join(m2, ".trail"), "dir");
  if (!ok) return;

  withFsProbes((probed) => {
    assert.deepEqual(seedGraph(wt1), { seeded: false });
    assert.deepEqual(seedGraph(wt2), { seeded: false });
    assertNoUncProbes(probed);
    assert.equal(probed.some((p) => p.includes(".trail")), false, `unexpected .trail probes: ${JSON.stringify(probed)}`);
  });
});

test("mainWorktreeRoot rejects self-referential commondir", (t) => {
  const root = tmpRepo("net-trail-selfwt");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const selfWt = join(root, "self-wt");
  const gitdir = join(selfWt, "worktrees", "w");
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, "commondir"), "../../.git\n");
  const dot = join(selfWt, ".git");
  writeFileSync(dot, "gitdir: ./worktrees/w\n");

  const realLstat = fs.lstatSync;
  const commondir = join(gitdir, "commondir");
  let sawCommondir = false;
  const lstatMock = mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    const s = String(p);
    if (s === commondir) sawCommondir = true;
    if (sawCommondir && s === dot) return realLstat(selfWt, opts);
    return realLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(mainWorktreeRoot(selfWt), null);
  } finally {
    lstatMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("anchors-git and anchors-wide handle ENOTDIR, missing remotes and UNC headBranch", (t) => {
  const root = tmpRepo("net-trail-edges");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const realLstat = fs.lstatSync;
  const plainFile = join(root, "plain-file");
  writeFileSync(plainFile, "x\n");
  assert.equal(gitOf(join(plainFile, "sub")), null);
  const eaccesMock = mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    if (String(p) === join(plainFile, ".git")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return realLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(gitOf(plainFile), null);
  } finally {
    eaccesMock.mock.restore();
    syncBuiltinESMExports();
  }

  const fileRemotesRepo = join(root, "file-remotes");
  mkdirSync(join(fileRemotesRepo, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(fileRemotesRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(fileRemotesRepo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');
  writeFileSync(join(fileRemotesRepo, ".git", "refs", "remotes"), "not-a-dir\n");
  assert.deepEqual(
    branchGone(gitOf(fileRemotesRepo)!, { kind: "branch", name: "main", via: "checkout", step: 1, line: "git checkout main" }),
    { gone: true },
  );

  const noRemotesRepo = join(root, "no-remotes");
  mkdirSync(join(noRemotesRepo, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(noRemotesRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(noRemotesRepo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');
  assert.deepEqual(
    branchGone(gitOf(noRemotesRepo)!, { kind: "branch", name: "main", via: "checkout", step: 1, line: "git checkout main" }),
    { gone: true },
  );

  assert.equal(headBranch(""), null);
  assert.equal(headBranch("\\\\0.0.0.0\\share"), null);
  assert.deepEqual(wideGone(workflowSkill("s-unc-posix"), "/x/../??/UNC/0.0.0.0/share", {}, { scan: false }), []);
  const cwdMock = mock.method(process, "cwd", () => "\\\\0.0.0.0\\share");
  try {
    assert.deepEqual(wideGone(workflowSkill("s-unc-cwd"), "rel", {}, { scan: false }), []);
  } finally {
    cwdMock.mock.restore();
  }
});

test("canonicalWalkRoot, walkDir and safeRealpath block intermediate-symlink .. escapes to UNC leaves (S1)", (t) => {
  const root = tmpRepo("net-s1-escape");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(other, "dir"), { recursive: true });
  mkdirSync(join(other, "victim"), { recursive: true });
  writeFileSync(join(other, "victim", "ok.ts"), "export const ok = 1;\n");
  writeFileSync(join(other, "victim-file.ts"), "export const vf = 1;\n");

  const ok =
    plantSymlink(t, join(other, "dir"), join(repo, "link"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\evil", join(repo, "victim"), "dir") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\evil.ts", join(repo, "victim-file.ts"), "file") &&
    plantSymlink(t, "\\\\0.0.0.0\\share\\missing", join(repo, "missing"), "dir");
  if (!ok) return;

  const victimEscape = `${repo}${sep}link${sep}..${sep}victim`;
  const fileEscape = `${repo}${sep}link${sep}..${sep}victim-file.ts`;
  const missingEscape = `${repo}${sep}link${sep}..${sep}missing`;
  withFsProbes((_probed, allProbed) => {
    assert.equal(canonicalWalkRoot(victimEscape), realpathSync(join(other, "victim")));
    assert.equal(canonicalWalkRoot(fileEscape), realpathSync(join(other, "victim-file.ts")));
    assert.equal(walkDir(victimEscape).some((p) => p.endsWith("ok.ts")), true);
    assert.throws(() => safeRealpath(missingEscape, true), /broken symbolic link|ENOENT/i);
    assert.equal(
      allProbed.some((p) => p.startsWith(join(repo, "victim")) || p.startsWith(join(repo, "missing"))),
      false,
      `probed victim/missing: ${JSON.stringify(allProbed)}`,
    );
  });

  const origRealpath = fs.realpathSync;
  const realUncMock = mock.method(fs, "realpathSync", (p: fs.PathLike) =>
    String(p).endsWith("victim") ? "\\\\0.0.0.0\\share\\real" : origRealpath(p),
  );
  syncBuiltinESMExports();
  try {
    assert.throws(() => safeRealpath(victimEscape), /refusing network symbolic link/);
  } finally {
    realUncMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("wideGone and anchors-git reject symlinked refs/remotes/<remote> without UNC probes (S4)", (t) => {
  const root = tmpRepo("net-s4-origin");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
  mkdirSync(join(repo, ".git", "refs", "remotes"), { recursive: true });
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');
  writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${"a".repeat(40)}\n`);
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  if (!plantSymlink(t, "\\\\0.0.0.0\\share\\remotes", join(repo, ".git", "refs", "remotes", "origin"), "dir")) return;

  withFsProbes((_probed, allProbed) => {
    assert.deepEqual(wideGone(workflowSkill("s-unc-origin"), repo, {}, { scan: false }), []);
    const badGit = { common: "\\\\0.0.0.0\\share", remotes: new Map(), packed: undefined, reftable: false, sparse: false };
    assert.equal(refOid(badGit, "refs/heads/main"), null);
    assert.equal(branchGone(badGit, { kind: "branch", name: "main", via: "checkout", step: 1, line: "git checkout main" }), null);
    assertNoUncProbes(allProbed);
  });
});

test("resolveInsideReal, hasGitEntry and checkoutRoot handle ENOTDIR and EACCES non-fatally (S6)", (t) => {
  const root = tmpRepo("net-s6-errors");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plainFile = join(root, "plain-file");
  const okFile = join(root, "ok.txt");
  const commonDir = join(root, "packed-common");
  mkdirSync(commonDir, { recursive: true });
  writeFileSync(plainFile, "x\n");
  writeFileSync(okFile, "ok\n");

  assert.equal(resolveInsideReal(root, realpathSync(root), join(plainFile, "child")), null);
  assert.equal(hasGitEntry(plainFile), false);
  assert.equal(checkoutRoot(join(plainFile, "sub")), null);

  const realLstat = fs.lstatSync;
  const eaccesMock = mock.method(fs, "lstatSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    const s = String(p);
    if (s === okFile || s === join(root, ".git") || s.endsWith("packed-refs")) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return realLstat(p, opts);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(resolveInsideReal(root, realpathSync(root), okFile), null);
    assert.equal(hasGitEntry(root), false);
    assert.equal(checkoutRoot(root), null);
    assert.equal(refOid({ common: commonDir, remotes: new Map(), packed: undefined, reftable: false, sparse: false }, "refs/heads/main"), null);
  } finally {
    eaccesMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("anchors-git handles ENOTDIR on refs/remotes and refs/remotes/<remote>", (t) => {
  const root = tmpRepo("net-git-enotdir");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fileRemotes = join(root, "file-remotes");
  mkdirSync(join(fileRemotes, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(fileRemotes, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(fileRemotes, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');
  writeFileSync(join(fileRemotes, ".git", "refs", "remotes"), "not-a-dir\n");
  assert.deepEqual(repoBranches(fileRemotes), new Set());

  const fileOrigin = join(root, "file-origin");
  mkdirSync(join(fileOrigin, ".git", "refs", "remotes"), { recursive: true });
  mkdirSync(join(fileOrigin, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(fileOrigin, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(fileOrigin, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');
  writeFileSync(join(fileOrigin, ".git", "refs", "remotes", "origin"), "not-a-dir\n");
  assert.deepEqual(repoBranches(fileOrigin), new Set());
  assert.equal(
    branchGone(gitOf(fileOrigin)!, { kind: "branch", name: "feat", via: "push", remote: "origin", step: 1 }),
    null,
  );
});
