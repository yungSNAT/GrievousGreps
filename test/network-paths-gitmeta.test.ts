/**
 * Regression checks for git metadata worktree config/include handling (`B3`),
 * fail-closed `statOptional`/`EACCES` checks (`S8`), and pre-resolve network
 * path checks in `hasSafeGitMetadata` (`S9`).
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(altPath, "\n \t\n");
  assert.equal(hasSafeGitMetadata(repo), true);
  for (const badAlt of ["pack2\n", "# comment\n", "//0.0.0.0/share/objs\n", "../../outside\n"]) {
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

test("walkDir falls back when git is absent from PATH and linked-worktree alternates are refused", (t) => {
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
  assert.equal(hasSafeGitMetadata(wt), false);
  rmSync(join(wtGitDir, "objects"), { recursive: true });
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

test("hasSafeGitMetadata blocks symlinked sharedindex.*, info/pack/http-alternates and overflow caps", (t) => {
  const root = tmpRepo("net-gitmeta-splitidx");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outsideFile = join(root, "outside_idx.bin");
  writeFileSync(outsideFile, "DIRC\n");

  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]);
  gitOk(repo, ["update-index", "--split-index"]);
  const sharedName = readdirSync(join(repo, ".git")).find((n) => n.toLowerCase().startsWith("sharedindex."));
  assert.ok(sharedName, "git update-index --split-index creates sharedindex.*");
  assert.equal(hasSafeGitMetadata(repo), true);

  const sharedPath = join(repo, ".git", sharedName);
  rmSync(sharedPath);
  if (plantSymlink(t, outsideFile, sharedPath, "file")) {
    assert.equal(hasSafeGitMetadata(repo), false);
    const walked = walkDir(repo);
    assert.equal(walked.some((f) => f.endsWith("ok.ts")), true);
    assert.equal(walked.some((f) => f.endsWith("outside_idx.bin")), false);
    rmSync(sharedPath, { force: true });
  }
  mkdirSync(sharedPath);
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(sharedPath, { recursive: true, force: true });

  const repo2 = initCleanRepo(root, "repo2");
  const infoDir = join(repo2, ".git", "info");
  const objInfo = join(repo2, ".git", "objects", "info");
  const packDir = join(repo2, ".git", "objects", "pack");
  mkdirSync(infoDir, { recursive: true });
  mkdirSync(objInfo, { recursive: true });
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(objInfo, "packs"), "");
  assert.equal(hasSafeGitMetadata(repo2), true);

  const attrs = join(infoDir, "attributes");
  if (plantSymlink(t, outsideFile, attrs, "file")) {
    assert.equal(hasSafeGitMetadata(repo2), false);
    rmSync(attrs, { force: true });
  }

  const httpAlt = join(objInfo, "http-alternates");
  writeFileSync(httpAlt, "http://evil.invalid/objs\n");
  assert.equal(hasSafeGitMetadata(repo2), false);
  rmSync(httpAlt);

  const symPackFile = join(packDir, "pack-bad.pack");
  if (plantSymlink(t, outsideFile, symPackFile, "file")) {
    assert.equal(hasSafeGitMetadata(repo2), false);
    rmSync(symPackFile, { force: true });
  }

  rmSync(infoDir, { recursive: true, force: true });
  writeFileSync(infoDir, "not-a-dir");
  assert.equal(hasSafeGitMetadata(repo2), false);
  rmSync(infoDir);
  mkdirSync(infoDir);
  writeFileSync(join(infoDir, "exclude"), "");
  rmSync(packDir, { recursive: true, force: true });
  if (plantSymlink(t, join(root, "outside-pack"), packDir, "dir")) {
    assert.equal(hasSafeGitMetadata(repo2), false);
    rmSync(packDir, { force: true });
  }
  mkdirSync(packDir, { recursive: true });

  // Unreadable objects/info/alternates, lstat EACCES on entries, and readdir overflow/error fail closed.
  const alt = join(objInfo, "alternates");
  writeFileSync(alt, "\n");
  const origOpen = fs.openSync;
  mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(p).replaceAll("\\", "/").endsWith("/objects/info/alternates")) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return origOpen(p, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(hasSafeGitMetadata(repo2), false);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  rmSync(alt);

  for (const suffix of ["/.git/HEAD", "/.git/info/exclude"]) {
    const origLstat = fs.lstatSync;
    mock.method(fs, "lstatSync", ((p: fs.PathLike, opts?: fs.StatOptions) => {
      if (String(p).replaceAll("\\", "/").endsWith(suffix)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return origLstat(p, opts);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      assert.equal(hasSafeGitMetadata(repo2), false, suffix);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  }

  for (const [targetSuffix, ret] of [
    ["/.git", new Array(2049).fill("x")],
    ["/.git/objects/pack", new Array(2049).fill("p")],
    ["/.git", "throw"],
  ] as const) {
    const origReaddir = fs.readdirSync;
    mock.method(fs, "readdirSync", ((p: fs.PathLike, opts?: unknown) => {
      if (String(p).replaceAll("\\", "/").endsWith(targetSuffix)) {
        if (ret === "throw") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return ret as never;
      }
      return origReaddir(p, opts as never);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    try {
      assert.equal(hasSafeGitMetadata(repo2), false, targetSuffix);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test("hasSafeGitMetadata enforces config syntax across all keys (S1)", (t) => {
  const root = tmpRepo("net-gitmeta-s1");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const cfgPath = join(repo, ".git", "config");
  const origCfg = readFileSync(cfgPath, "utf8");

  for (const ok of [
    "[core]\n\tbare",
    "[core]\n\tbare ; inline comment",
    "[user]\n\tsigningkey =",
    "[user]\n\tsigningkey = \"\" # empty comment",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${ok}\n`);
    assert.equal(hasSafeGitMetadata(repo), true, ok);
  }

  for (const bad of [
    "[core]\n\tbare = \"unclosed",
    "[core]\n\tfoo = bar \\",
    "[core]\n\tfoo = \\z",
    "[core]\n\tbare extra",
    "[core]\n\tworktree =",
  ]) {
    writeFileSync(cfgPath, `${origCfg}\n${bad}\n`);
    assert.equal(hasSafeGitMetadata(repo), false, bad);
  }
});

test("hasSafeGitMetadata refuses symlinked loose objects and over-deep object directories (B3a)", (t) => {
  const root = tmpRepo("net-gitmeta-loose");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outsideFile = join(root, "outside_obj.bin");
  writeFileSync(outsideFile, "x");
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  const objects = join(repo, ".git", "objects");
  const fanout = readdirSync(objects).find((n) => /^[0-9a-f]{2}$/.test(n));
  assert.ok(fanout, "git add writes a loose object");
  const loose = join(objects, fanout, readdirSync(join(objects, fanout))[0]);
  assert.equal(hasSafeGitMetadata(repo), true);

  mkdirSync(join(objects, "info", "commit-graphs"), { recursive: true });
  assert.equal(hasSafeGitMetadata(repo), true);
  mkdirSync(join(objects, "x", "y", "z"), { recursive: true });
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(join(objects, "x"), { recursive: true });

  rmSync(loose, { force: true });
  if (plantSymlink(t, outsideFile, loose, "file")) {
    assert.equal(hasSafeGitMetadata(repo), false);
    const walked = walkDir(repo);
    assert.equal(walked.some((f) => f.endsWith("ok.ts")), true);
    assert.equal(walked.some((f) => f.endsWith("outside_obj.bin")), false);
  }
});

test("hasSafeGitMetadata refuses an alternate store whose own alternates escape (B3b)", (t) => {
  const root = tmpRepo("net-gitmeta-altstore");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outsideAlt = join(root, "outside_alternates");
  writeFileSync(outsideAlt, `${join(root, "outside-objects")}\n`);
  const repo = initCleanRepo(root, "repo");
  const store = join(repo, ".git", "alt-objects");
  const nested = join(store, "info", "alternates");
  mkdirSync(join(store, "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "objects", "info", "alternates"), "../alt-objects\n");

  writeFileSync(nested, `${join(root, "outside-objects")}\n`);
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(nested);
  if (plantSymlink(t, outsideAlt, nested, "file")) {
    assert.equal(hasSafeGitMetadata(repo), false);
  }

  // objects/Info is objects/info on a case-insensitive filesystem.
  rmSync(join(repo, ".git", "objects", "info"), { recursive: true });
  mkdirSync(join(repo, ".git", "objects", "Info"));
  assert.equal(hasSafeGitMetadata(repo), true);
  writeFileSync(join(repo, ".git", "objects", "Info", "alternates"), "../alt-objects\n");
  assert.equal(hasSafeGitMetadata(repo), false);
});
