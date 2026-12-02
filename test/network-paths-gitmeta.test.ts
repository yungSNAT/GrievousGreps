/**
 * Regression checks for git metadata worktree config/include handling (`B3`),
 * fail-closed `statOptional`/`EACCES` checks (`S8`), and pre-resolve network
 * path checks in `hasSafeGitMetadata` (`S9`).
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpRepo } from "./helpers.js";
import { plantSymlink, withFsProbes } from "./network-paths-fixtures.js";
import { hasSafeGitMetadata, walkDir } from "../src/ingest/fs.js";
import { readCommonGitDir, statOptional } from "../src/util/safe-fs.js";

function gitOk(cwd: string, args: string[]): void {
  assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0);
}

function initCleanRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "ok.ts"), "export const ok = 1;\n");
  gitOk(repo, ["init", "-q"]);
  return repo;
}

test("hasSafeGitMetadata rejects config.worktree symlinks/dirs, unreadable configs, and include directives", (t) => {
  const root = tmpRepo("net-gitmeta-b3");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "outside.cfg");
  writeFileSync(outside, "[user]\n\tname = bad\n");
  const repo = initCleanRepo(root, "repo");
  const cfgPath = join(repo, ".git", "config");
  const origCfg = readFileSync(cfgPath, "utf8");
  const wtCfg = join(repo, ".git", "config.worktree");

  assert.equal(hasSafeGitMetadata(repo), true);

  writeFileSync(wtCfg, "[core]\n\tbare = false\n");
  assert.equal(hasSafeGitMetadata(repo), true);

  writeFileSync(wtCfg, "[includeIf \"gitdir:/\"]\n\tpath = /outside/cfg\n");
  assert.equal(hasSafeGitMetadata(repo), false);

  rmSync(wtCfg, { force: true });
  mkdirSync(wtCfg);
  assert.equal(hasSafeGitMetadata(repo), false);

  rmSync(wtCfg, { recursive: true, force: true });
  if (plantSymlink(t, outside, wtCfg, "file")) {
    assert.equal(hasSafeGitMetadata(repo), false);
    rmSync(wtCfg, { force: true });
  }

  writeFileSync(cfgPath, `${origCfg}\n  [Include]\n\tpath = //evil/share/cfg\n`);
  assert.equal(hasSafeGitMetadata(repo), false);
  writeFileSync(cfgPath, origCfg);
  assert.equal(hasSafeGitMetadata(repo), true);
});

test("hasSafeGitMetadata catches inline/stacked include headers while ignoring comments and quotes", (t) => {
  const root = tmpRepo("net-gitmeta-inline");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const cfgPath = join(repo, ".git", "config");
  const origCfg = readFileSync(cfgPath, "utf8");

  const safeCfg = `${origCfg}\n# [include] path = /x\n; [includeIf "gitdir:/"]\n[branch "x\\"\\\\[include]"]\n\tnote = "val[include]"\n`;
  writeFileSync(cfgPath, safeCfg);
  assert.equal(hasSafeGitMetadata(repo), true);

  for (const badHeader of [
    "[core][include] path = /evil/cfg",
    "[core] [include] path = /evil/cfg",
    "[core][includeIf \"gitdir:/\"] path = /evil/cfg",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${badHeader}\n`);
    assert.equal(hasSafeGitMetadata(repo), false, badHeader);
  }
});

test("hasSafeGitMetadata fails closed when .git/config openSync throws EACCES", (t) => {
  const root = tmpRepo("net-gitmeta-open");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const origOpen = fs.openSync;
  mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(p).replaceAll("\\", "/").endsWith("/.git/config")) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return origOpen(p, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(hasSafeGitMetadata(repo), false);
    assert.equal(walkDir(repo).some((p) => p.endsWith("ok.ts")), true);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("statOptional, readCommonGitDir, and hasSafeGitMetadata fail closed on EACCES", (t) => {
  const root = tmpRepo("net-gitmeta-s8");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");

  assert.equal(statOptional(join(repo, "missing.txt")), undefined);
  assert.ok(statOptional(join(repo, "ok.ts"))?.isFile());
  assert.equal(readCommonGitDir("\\\\0.0.0.0\\share\\.git"), null);

  for (const suffix of ["/.git/commondir", "/.git/objects/info", "/.git"]) {
    const origLstat = fs.lstatSync;
    mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatOptions) => {
      if (String(p).replaceAll("\\", "/").endsWith(suffix)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return origLstat(p, opts);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      if (suffix === "/.git/commondir") {
        assert.equal(statOptional(join(repo, ".git", "commondir")), null);
        assert.equal(readCommonGitDir(join(repo, ".git")), null);
      }
      assert.equal(hasSafeGitMetadata(repo), false);
      assert.equal(walkDir(repo).some((p) => p.endsWith("ok.ts")), true);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test("hasSafeGitMetadata rejects network paths and mocked UNC cwd before probing", () => {
  withFsProbes((_probed, allProbed) => {
    for (const bad of ["", "\\\\0.0.0.0\\share\\repo", "//host/share/repo", "smb://0.0.0.0/share/repo"]) {
      assert.equal(hasSafeGitMetadata(bad), false, bad);
    }
    if (sep === "/") {
      assert.equal(hasSafeGitMetadata("/x/../??/UNC/0.0.0.0/share"), false);
    } else {
      mock.method(process, "cwd", () => "\\\\0.0.0.0\\share");
      try {
        assert.equal(hasSafeGitMetadata("rel"), false);
      } finally {
        mock.restoreAll();
      }
    }
    assert.equal(allProbed.some((p) => p.includes("0.0.0.0")), false);
  });
});
