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
import { hasSafeGitMetadata, safeGitEnv, walkDir } from "../src/ingest/fs.js";
import { readCommonGitDir, resolvePointerTarget, statOptional } from "../src/util/safe-fs.js";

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

test("hasSafeGitMetadata rejects unsafe config keys, unclosed sections, and unsafe alternates", (t) => {
  const root = tmpRepo("net-gitmeta-keys");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const cfgPath = join(repo, ".git", "config");
  const origCfg = readFileSync(cfgPath, "utf8");
  const altPath = join(repo, ".git", "objects", "info", "alternates");

  writeFileSync(cfgPath, `${origCfg}\n[remote "origin"]\n\turl = https://example.com/helper/external\n[branch "x\\"\\\\]"]\n\tremote = origin\n`);
  assert.equal(hasSafeGitMetadata(repo), true);

  for (const bad of [
    "[core] excludesFile = /evil/ign",
    "[core]\n\tattributesFile = /evil/attr",
    "[core]\n\thooksPath = /evil/hooks",
    "[core]\n\tfsmonitor = /evil/mon",
    "[core]\n\tsshCommand = ssh",
    "[core]\n\taskpass = /evil/ask",
    "[credential]\n\thelper = !cmd",
    "[diff]\n\texternal = !cmd",
    "[extensions]\n\tworktreeConfig = true",
    "[extensions]\n\tobjectDirectory = /evil/obj",
    "[core]\n\talternateObjectDirectories = /evil/alt",
    "[unclosed\n\tkey = 1",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${bad}\n`);
    assert.equal(hasSafeGitMetadata(repo), false, bad);
  }
  writeFileSync(cfgPath, origCfg);

  mkdirSync(join(repo, ".git", "objects", "pack2"), { recursive: true });
  writeFileSync(altPath, "# comment\n\npack2\n");
  assert.equal(hasSafeGitMetadata(repo), true);
  for (const badAlt of ["//0.0.0.0/share/objs\n", "../../outside\n"]) {
    writeFileSync(altPath, badAlt);
    assert.equal(hasSafeGitMetadata(repo), false, badAlt);
  }
  rmSync(altPath);
  mkdirSync(altPath);
  assert.equal(hasSafeGitMetadata(repo), false);
});

test("walkDir neutralizes core.excludesFile in repo config, GIT_CONFIG_GLOBAL, and GIT_CONFIG_PARAMETERS", (t) => {
  const root = tmpRepo("net-git-excludes");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const extIgn = join(root, "ext.ignore");
  writeFileSync(extIgn, "secret_ignored.ts\n");
  writeFileSync(join(repo, ".gitignore"), "git_ignored.ts\n");
  writeFileSync(join(repo, "git_ignored.ts"), "export const g = 1;\n");
  writeFileSync(join(repo, "secret_ignored.ts"), "export const s = 1;\n");

  assert.equal(safeGitEnv({}, true).GIT_CONFIG_GLOBAL, "NUL");
  assert.equal(safeGitEnv({}, false).GIT_CONFIG_GLOBAL, "/dev/null");

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevParams = process.env.GIT_CONFIG_PARAMETERS;
  process.env.GIT_CONFIG_GLOBAL = extIgn;
  process.env.GIT_CONFIG_PARAMETERS = `'core.excludesFile=${extIgn.replaceAll("\\", "/")}'`;
  try {
    assert.equal(hasSafeGitMetadata(repo), true);
    for (const opts of [{}, { followSubmodules: true }]) {
      const files = walkDir(repo, undefined, opts);
      assert.equal(files.some((f) => f.endsWith("secret_ignored.ts")), true);
      assert.equal(files.some((f) => f.endsWith("git_ignored.ts")), false);
    }
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = prevParams;
  }

  gitOk(repo, ["config", "core.excludesFile", extIgn]);
  assert.equal(hasSafeGitMetadata(repo), false);
  assert.equal(walkDir(repo).some((f) => f.endsWith("secret_ignored.ts")), true);
});

test("walkDir falls back when git is absent from PATH and alternates stay worktree-scoped", (t) => {
  const root = tmpRepo("net-gitmeta-fallback");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  process.env.PATH = root;
  process.env.Path = root;
  try {
    assert.equal(walkDir(repo, undefined, { followSubmodules: true }).some((f) => f.endsWith("ok.ts")), true);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathWin === undefined) delete process.env.Path;
    else process.env.Path = prevPathWin;
  }

  assert.equal(resolvePointerTarget(repo, "ok.ts", false), null);
  const wt = join(root, "wt");
  gitOk(repo, ["worktree", "add", "-q", wt]);
  const wtGitDir = join(repo, ".git", "worktrees", "wt");
  mkdirSync(join(wtGitDir, "objects", "info"), { recursive: true });
  mkdirSync(join(repo, ".git", "objects", "shared"), { recursive: true });
  writeFileSync(join(wtGitDir, "objects", "info", "alternates"), "../../../objects/shared\n");
  assert.equal(hasSafeGitMetadata(wt), true);

  // If main .git/config pins core.worktree = .., it points to main repo, not linked worktree `wt`.
  const origCfg = readFileSync(join(repo, ".git", "config"), "utf8");
  writeFileSync(join(repo, ".git", "config"), `${origCfg}\n[core]\n\tworktree = ..\n`);
  assert.equal(hasSafeGitMetadata(repo), true);
  assert.equal(hasSafeGitMetadata(wt), false);
  writeFileSync(join(repo, ".git", "config"), origCfg);
});

test("hasSafeGitMetadata rejects unsafe core.worktree targets and malformed entries without probing", (t) => {
  const root = tmpRepo("net-gitmeta-worktree");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "leak_only.ts"), "export const leak = 1;\n");

  const repo = initCleanRepo(root, "repo");
  const subDir = join(repo, "sub");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, "inside.ts"), "export const inside = 1;\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const ign = 1;\n");

  const cfgPath = join(repo, ".git", "config");
  const origCfg = readFileSync(cfgPath, "utf8");

  // Legitimate self-pointing worktree forms (quoted, inline comments, duplicate safe keys).
  for (const okWorktree of [
    "[core]\n\tworktree = ..",
    "[core]\n\tworktree = \"..\" # trailing comment",
    "[core]\n\tworktree = .. ; semicolon comment\n\tworktree = \"..\"",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${okWorktree}\n`);
    assert.equal(hasSafeGitMetadata(repo), true, okWorktree);
    assert.equal(hasSafeGitMetadata(subDir), true, okWorktree);
  }

  // UNC probe & external directory redirection must fail closed before git runs.
  for (const bad of [
    "[core]\n\tworktree = //0.0.0.0/share/evil",
    "[core]\n\tworktree = \"//0.0.0.0/share/evil\"",
    `[core]\n\tworktree = ${outside.replaceAll("\\", "/")}`,
    "[core]\n\tworktree = ../outside",
    "[core]\n\tworktree = ..\\..\\outside",
    "[core]\n\tworktree = ../repo/sub",
    "[core]\n\tworktree = ..\n\tworktree = ../outside",
    "[core]\n\tworktree",
    "[core]\n\tworktree = \"\"",
    "[core]\n\tworktree =   # empty",
    "[core]\n\tworktree = \"..",
    "[core]\n\tworktree = \"..\" \"extra\"",
    "[core]\n\tworktree = \\\n..",
    "[core]\n\tworktree = ..\\0",
    "[core]\n\tworktree = ..\\\"",
    "[core]\n\t\"bad\" = 1",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${bad}\n`);
    withFsProbes((_probed, allProbed) => {
      assert.equal(hasSafeGitMetadata(repo), false, bad);
      assert.equal(allProbed.some((p) => p.includes("0.0.0.0")), false);
      for (const opts of [{}, { followSubmodules: true }]) {
        const files = walkDir(repo, undefined, opts);
        assert.equal(files.some((f) => f.endsWith("leak_only.ts")), false, bad);
        assert.equal(files.some((f) => f.endsWith("ok.ts")), true, bad);
      }
    });
  }

  // Fail closed if resolving worktreeRoot itself fails while checking core.worktree.
  writeFileSync(cfgPath, `${origCfg}\n[core]\n\tworktree = ..\n`);
  const origLstat = fs.lstatSync;
  const normRepo = repo.replaceAll("\\", "/").toLowerCase();
  mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatOptions) => {
    if (String(p).replaceAll("\\", "/").toLowerCase() === normRepo) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return origLstat(p, opts);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try {
    assert.equal(hasSafeGitMetadata(repo), false);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  writeFileSync(cfgPath, origCfg);
});

test("walkDir with --follow-submodules and subdir walks support real module worktree configs", (t) => {
  const root = tmpRepo("net-gitmeta-submodule");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = join(root, "child");
  mkdirSync(child, { recursive: true });
  writeFileSync(join(child, "sub.ts"), "export const sub = 1;\n");
  writeFileSync(join(child, ".gitignore"), "sub_ignored.ts\n");
  writeFileSync(join(child, "sub_ignored.ts"), "export const si = 1;\n");
  gitOk(child, ["init", "-q"]);
  gitOk(child, ["add", "sub.ts", ".gitignore"]);
  gitOk(child, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "sub"]);

  const parent = join(root, "parent");
  mkdirSync(join(parent, "sub"), { recursive: true });
  writeFileSync(join(parent, "root.ts"), "export const r = 1;\n");
  writeFileSync(join(parent, "sub", "nested.ts"), "export const n = 1;\n");
  writeFileSync(join(parent, ".gitignore"), "parent_ignored.ts\n");
  writeFileSync(join(parent, "parent_ignored.ts"), "export const pi = 1;\n");
  writeFileSync(join(parent, "sub", "parent_ignored.ts"), "export const spi = 1;\n");
  gitOk(parent, ["init", "-q"]);
  gitOk(parent, ["add", "root.ts", "sub/nested.ts", ".gitignore"]);
  gitOk(parent, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "parent"]);
  gitOk(parent, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child.replaceAll("\\", "/"), "my mods/sub 1"]);
  gitOk(parent, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "add sub"]);

  // Add ignored file inside checked-out submodule to prove git ls-files honors its ignore rules too.
  writeFileSync(join(parent, "my mods", "sub 1", "sub_ignored.ts"), "export const si = 2;\n");

  const withSubs = walkDir(parent, undefined, { followSubmodules: true });
  assert.equal(withSubs.some((f) => f.endsWith("root.ts")), true);
  assert.equal(withSubs.some((f) => f.endsWith("sub.ts")), true);
  assert.equal(withSubs.some((f) => f.endsWith("parent_ignored.ts")), false);
  assert.equal(withSubs.some((f) => f.endsWith("sub_ignored.ts")), false);

  // Walking a subdirectory still resolves parent GIT_DIR and GIT_WORK_TREE accurately.
  const subOnly = walkDir(join(parent, "sub"));
  assert.equal(subOnly.some((f) => f.endsWith("nested.ts")), true);
  assert.equal(subOnly.some((f) => f.endsWith("root.ts")), false);
  assert.equal(subOnly.some((f) => f.endsWith("parent_ignored.ts")), false);
});
