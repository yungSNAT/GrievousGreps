/**
 * Security boundary tests for UNC/symlinked git metadata (`commondir`, `config`),
 * workspace/scope discovery and `buildGraph` import/deploy resolution (`R6396`).
 */
import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { NETWORK_SAMPLES, plantSymlink, workflowSkill } from "./network-paths-fixtures.js";
import { repoWiredForTrail } from "../src/brand.js";
import { mapDirFor } from "../src/context/map-dir.js";
import { contextDirFor } from "../src/context/node-file.js";
import { buildGraph } from "../src/graph/build.js";
import { readGraph } from "../src/graph/write.js";
import { mainWorktreeRoot, seedGraph } from "../src/graph/seed.js";
import { walkDir } from "../src/ingest/fs.js";
import { discoverScopes, discoverWorkspaceChildren } from "../src/graph/scopes.js";
import { checkoutRoot, childCheckouts, remoteKey, repoPlace } from "../src/notes/home.js";
import { refsStamp } from "../src/notes/branches.js";
import { branchGone, gitOf, readSmall, refOid, repoBranches } from "../src/skills/anchors-git.js";
import { wideGone } from "../src/skills/anchors-wide.js";
import { existsInside, hasGitEntry, readCommonGitDir, readGitDirPointer } from "../src/util/safe-fs.js";

function initFakeRepo(dir: string, gitDir: string, url: string, fill = "a"): void {
  mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
  mkdirSync(join(gitDir, "refs", "remotes", "origin"), { recursive: true });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(gitDir, "config"), `[remote "origin"]\n\turl = ${url}\n`);
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(gitDir, "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  writeFileSync(join(gitDir, "refs", "remotes", "origin", "main"), `${fill.repeat(40)}\n`);
  writeFileSync(join(gitDir, "refs", "heads", "main"), `${fill.repeat(40)}\n`);
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: CI\n");
}

test("git metadata readers skip UNC pointers and UNC commondir targets", (t) => {
  const root = tmpRepo("net-git");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const uncRepo = join(root, "unc-gitdir");
  mkdirSync(uncRepo, { recursive: true });
  writeFileSync(join(uncRepo, ".git"), "gitdir: \\\\0.0.0.0\\share\\repo\\.git\\worktrees\\wt\n");
  assert.equal(mainWorktreeRoot(uncRepo), null);
  assert.equal(gitOf(uncRepo), null);
  assert.equal(refsStamp(uncRepo), "");

  const commondirWt = join(root, "commondir-wt");
  const localGitDir = join(root, "worktrees", "wt");
  mkdirSync(commondirWt, { recursive: true });
  mkdirSync(localGitDir, { recursive: true });
  writeFileSync(join(localGitDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(localGitDir, "commondir"), "\\\\0.0.0.0\\share\\repo\\.git\n");
  writeFileSync(join(commondirWt, ".git"), `gitdir: ${localGitDir}\n`);
  assert.equal(mainWorktreeRoot(commondirWt), null);
  assert.equal(gitOf(commondirWt), null);
  assert.equal(refsStamp(commondirWt), "");
  assert.equal(remoteKey(commondirWt), null);
});

test("git metadata readers handle out-of-checkout worktrees, empty commondir, and malformed .git", (t) => {
  const root = tmpRepo("net-git-valid");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const outsideMain = join(root, "outside-main");
  mkdirSync(join(outsideMain, ".git", "worktrees", "wt"), { recursive: true });
  writeFileSync(join(outsideMain, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/outside\n');
  writeFileSync(join(outsideMain, ".git", "worktrees", "wt", "commondir"), "../..\n");
  const realWt = join(root, "real-wt");
  mkdirSync(realWt, { recursive: true });
  writeFileSync(join(realWt, ".git"), `gitdir: ${join(outsideMain, ".git", "worktrees", "wt")}\n`);
  assert.equal(remoteKey(realWt)?.key, "github.com/example/outside");
  assert.equal(mainWorktreeRoot(realWt), outsideMain);

  const emptyCommonWt = join(root, "empty-common-wt");
  const emptyCommonGit = join(root, "empty-common-git");
  mkdirSync(emptyCommonWt, { recursive: true });
  mkdirSync(emptyCommonGit, { recursive: true });
  writeFileSync(join(emptyCommonGit, "commondir"), "   \n");
  writeFileSync(join(emptyCommonWt, ".git"), `gitdir: ${emptyCommonGit}\n`);
  assert.equal(refsStamp(emptyCommonWt), "0");
  assert.equal(mainWorktreeRoot(emptyCommonWt), null);

  const nestedBadGit = join(outsideMain, "bad-sub");
  mkdirSync(nestedBadGit, { recursive: true });
  writeFileSync(join(nestedBadGit, ".git"), "not-a-gitdir-line\n");
  assert.equal(gitOf(nestedBadGit), null);
});

test("git metadata readers refuse symlinked .git, commondir, and config entries", (t) => {
  const root = tmpRepo("net-git-syms");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const symCommonWt = join(root, "sym-commondir-wt");
  const symCommonDir = join(root, "sym-common-main", ".git", "worktrees", "wt");
  mkdirSync(symCommonWt, { recursive: true });
  mkdirSync(symCommonDir, { recursive: true });
  writeFileSync(join(symCommonWt, ".git"), `gitdir: ${symCommonDir}\n`);
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\commondir", join(symCommonDir, "commondir"), "file")) {
    assert.equal(mainWorktreeRoot(symCommonWt), null);
    assert.equal(refsStamp(symCommonWt), "");
    assert.equal(remoteKey(symCommonWt), null);
    assert.equal(gitOf(symCommonWt), null);
  }

  const symCfgRepo = join(root, "sym-cfg-repo");
  mkdirSync(join(symCfgRepo, ".git"), { recursive: true });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\config", join(symCfgRepo, ".git", "config"), "file")) {
    assert.equal(remoteKey(symCfgRepo), null);
    assert.ok(repoPlace(symCfgRepo, { ...process.env, TRAIL_HOME: join(root, "trail-home") }).key.startsWith("local/"));
    assert.equal(gitOf(symCfgRepo)?.remotes.size, 0);
  }

  const symRepo = join(root, "sym-git");
  const outsideFile = join(root, "outside-wt-git");
  mkdirSync(symRepo, { recursive: true });
  writeFileSync(outsideFile, "gitdir: ./x\n");
  if (plantSymlink(t, outsideFile, join(symRepo, ".git"), "file")) {
    assert.equal(readSmall(join(symRepo, ".git")), null);
    assert.equal(mainWorktreeRoot(symRepo), null);
    assert.equal(gitOf(symRepo), null);
    assert.equal(remoteKey(symRepo), null);
  }
});

test("gitdir and commondir reject symlinked target dirs, broken/cyclic links, and dotdot escapes", (t) => {
  const root = tmpRepo("net-gitdir-sym");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wt = join(root, "wt");
  const validDir = join(root, "valid-git");
  mkdirSync(wt, { recursive: true });
  mkdirSync(validDir, { recursive: true });
  writeFileSync(join(root, "plain-file"), "not a dir\n");
  writeFileSync(join(wt, "notgit"), "gitdir: ../plain-file\n");
  assert.equal(readGitDirPointer(join(wt, "notgit"), wt), null);

  if (plantSymlink(t, "\\\\0.0.0.0\\share\\git", join(wt, "sym-unc"), "dir")) {
    writeFileSync(join(wt, ".git"), "gitdir: ./sym-unc\n");
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), null);
    assert.equal(mainWorktreeRoot(wt), null);
    assert.equal(gitOf(wt), null);
    assert.equal(refsStamp(wt), "");
    writeFileSync(join(wt, ".git"), "gitdir: ./sym-unc/../valid-git\n");
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), null);
    writeFileSync(join(validDir, "commondir"), "../wt/sym-unc\n");
    assert.equal(readCommonGitDir(validDir), null);
  }
  if (plantSymlink(t, join(wt, "missing"), join(wt, "broken"), "dir")) {
    writeFileSync(join(wt, ".git"), "gitdir: ./broken\n");
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), null);
  }
  const cycA = join(wt, "cyc-a");
  const cycB = join(wt, "cyc-b");
  if (plantSymlink(t, cycB, cycA, "dir") && plantSymlink(t, cycA, cycB, "dir")) {
    writeFileSync(join(wt, ".git"), "gitdir: ./cyc-a\n");
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), null);
  }
  if (process.platform === "win32" && /^[A-Za-z]:/.test(validDir)) {
    const verbatim = realpathSync(`\\\\?\\${validDir}`);
    writeFileSync(join(wt, ".git"), `gitdir: \\\\?\\${validDir}\n`);
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), verbatim);
    writeFileSync(join(wt, ".git"), `gitdir: //?/${validDir.replaceAll("\\", "/")}\n`);
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), verbatim);
    writeFileSync(join(wt, ".git"), `gitdir: ${validDir.slice(2)}\n`);
    assert.equal(readGitDirPointer(join(wt, ".git"), wt), realpathSync(validDir));
  }
});

test("git metadata helpers handle relative gitdirs, malformed pointers, and .git directory symlinks", (t) => {
  const root = tmpRepo("net-git-meta-edge");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dirRepo = join(root, "dir-repo");
  initFakeRepo(dirRepo, join(dirRepo, ".git"), "https://github.com/example/dir", "a");
  assert.notEqual(refsStamp(dirRepo), "");

  const relWt = join(root, "rel-wt");
  initFakeRepo(relWt, join(relWt, "actual-git"), "https://github.com/example/rel", "b");
  writeFileSync(join(relWt, ".git"), "gitdir: ./actual-git\n");
  assert.notEqual(refsStamp(relWt), "");

  const badWt = join(root, "bad-wt");
  mkdirSync(join(badWt, ".github", "workflows"), { recursive: true });
  writeFileSync(join(badWt, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(join(badWt, ".git"), "not-a-gitdir-line\n");
  assert.equal(remoteKey(badWt), null);

  const wideSkill = workflowSkill("s-000002");
  assert.deepEqual(wideGone(wideSkill, dirRepo, {}, { scan: false }).map((a) => a.name), ["deploy.yml"]);
  assert.deepEqual(wideGone(wideSkill, relWt, {}, { scan: false }).map((a) => a.name), ["deploy.yml"]);
  assert.deepEqual(wideGone(wideSkill, badWt, {}, { scan: false }), []);

  const uncWt = join(root, "unc-wt");
  mkdirSync(join(uncWt, ".github", "workflows"), { recursive: true });
  writeFileSync(join(uncWt, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(join(uncWt, ".git"), "gitdir: \\\\0.0.0.0\\share\\evil\n");
  assert.deepEqual(wideGone(wideSkill, uncWt, {}, { scan: false }), []);

  const symRepo = join(root, "sym-repo");
  mkdirSync(join(symRepo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(symRepo, ".github", "workflows", "ci.yml"), "name: CI\n");
  if (plantSymlink(t, join(dirRepo, ".git"), join(symRepo, ".git"), "dir")) {
    assert.equal(refsStamp(symRepo), "");
    assert.equal(remoteKey(symRepo), null);
    assert.deepEqual(wideGone(wideSkill, symRepo, {}, { scan: false }), []);
  }
});

test("anchors-git and refsStamp refuse symlinked packed-refs, loose ref dirs, and remote ref dirs", (t) => {
  const root = tmpRepo("net-git-refs");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
  mkdirSync(join(repo, ".git", "refs", "remotes"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/r\n');

  if (plantSymlink(t, "\\\\0.0.0.0\\share\\packed-refs", join(repo, ".git", "packed-refs"), "file")) {
    const git = gitOf(repo)!;
    assert.equal(refOid(git, "refs/heads/main"), null);
    assert.equal(branchGone(git, { kind: "branch", name: "main", via: "checkout", step: 1, line: "git checkout main" }), null);
    assert.equal(repoBranches(repo).size, 0);
  }
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\symdir", join(repo, ".git", "refs", "heads", "symdir"), "dir")) {
    const git = gitOf(repo)!;
    assert.equal(refOid(git, "refs/heads/symdir/main"), null);
    assert.equal(branchGone(git, { kind: "branch", name: "symdir/main", via: "checkout", step: 1, line: "git checkout symdir/main" }), null);
  }
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\remotes", join(repo, ".git", "refs", "remotes", "unc"), "dir")) {
    const before = refsStamp(repo);
    assert.notEqual(before, "");
    assert.equal(repoBranches(repo).has("main"), false);
  }
  const symRefsRepo = join(root, "sym-refs");
  mkdirSync(join(symRefsRepo, ".git"), { recursive: true });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\refs", join(symRefsRepo, ".git", "refs"), "dir")) {
    assert.equal(refsStamp(symRefsRepo), "0");
  }
});

test("anchors-wide and home refuse direct network paths, symlinked .github, and symlinked child .git", (t) => {
  const root = tmpRepo("net-wide-home");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ghSym = join(root, "gh-sym");
  mkdirSync(join(ghSym, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(ghSym, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(ghSym, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/gh\n');
  writeFileSync(join(ghSym, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\workflows", join(ghSym, ".github"), "dir")) {
    assert.deepEqual(wideGone(workflowSkill("s-000003"), ghSym, {}, { scan: false }), []);
  }
  for (const net of NETWORK_SAMPLES) {
    assert.equal(checkoutRoot(net), null);
    assert.deepEqual(childCheckouts(net), []);
    assert.equal(gitOf(net), null);
    assert.equal(refsStamp(net), "");
    assert.deepEqual(wideGone(workflowSkill("s-000004"), net, {}, { scan: false }), []);
  }
  const ws = join(root, "ws");
  mkdirSync(join(ws, "ok-child", ".git"), { recursive: true });
  mkdirSync(join(ws, "sym-child"), { recursive: true });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\child.git", join(ws, "sym-child", ".git"), "dir")) {
    assert.deepEqual(childCheckouts(ws), [join(ws, "ok-child")]);
  }
});

test("scopes skips symlinked package.json", (t) => {
  const root = tmpRepo("net-scopes");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(repo, "apps", "web"), { recursive: true });
  mkdirSync(join(repo, "deep", "one", "two"), { recursive: true });
  mkdirSync(join(outside, ".git"), { recursive: true });
  writeFileSync(join(outside, "package.json"), JSON.stringify({ workspaces: ["deep/one/two"] }));
  writeFileSync(join(repo, "apps", "web", "package.json"), JSON.stringify({ name: "web" }));
  writeFileSync(join(repo, "apps", "web", "index.ts"), "export const web = 1;\n");
  writeFileSync(join(repo, "deep", "one", "two", "package.json"), JSON.stringify({ name: "deep" }));
  writeFileSync(join(repo, "deep", "one", "two", "index.ts"), "export const deep = 1;\n");

  if (!plantSymlink(t, join(outside, "package.json"), join(repo, "package.json"), "file")) return;
  const scopes = discoverScopes(repo, [
    "apps/web/package.json",
    "apps/web/index.ts",
    "deep/one/two/package.json",
    "deep/one/two/index.ts",
  ]);
  assert.equal(scopes.some((s) => s.prefix === "deep/one/two"), false);

  const badJsonRepo = join(root, "bad-json");
  mkdirSync(join(badJsonRepo, "apps", "web"), { recursive: true });
  writeFileSync(join(badJsonRepo, "package.json"), "{not-valid-json");
  writeFileSync(join(badJsonRepo, "apps", "web", "package.json"), JSON.stringify({ name: "web" }));
  assert.deepEqual(
    discoverScopes(badJsonRepo, [
      join(badJsonRepo, "package.json"),
      join(badJsonRepo, "apps", "web", "package.json"),
    ]).map((s) => s.prefix),
    ["apps/web", ""],
  );
});

test("workspace skips multi-hop UNC children and walkDir skips symlinked gitlinks", (t) => {
  const root = tmpRepo("net-walk");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  mkdirSync(join(outside, ".git"), { recursive: true });
  writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");

  const wsRoot = join(root, "ws");
  const wsHold = join(root, "ws-hold");
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(wsHold, { recursive: true });
  const hasWsUnc = plantSymlink(t, "\\\\0.0.0.0\\share\\child", join(wsRoot, "unc-child"), "dir");
  const hasWsHop2 = hasWsUnc && plantSymlink(t, "\\\\0.0.0.0\\share\\hop", join(wsHold, "hop2"), "dir");
  const hasWsHop1 = hasWsHop2 && plantSymlink(t, join(wsHold, "hop2"), join(wsRoot, "hop-child"), "dir");
  const hasWsVia = hasWsHop1 && plantSymlink(t, join(wsRoot, "unc-child", "target"), join(wsRoot, "via-child"), "dir");
  if (hasWsVia) assert.deepEqual(discoverWorkspaceChildren(wsRoot), []);

  const gitRepo = join(root, "git-sub");
  mkdirSync(gitRepo, { recursive: true });
  writeFileSync(join(gitRepo, "root.ts"), "export const r = 1;\n");
  assert.equal(spawnSync("git", ["init"], { cwd: gitRepo, encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["add", "root.ts"], { cwd: gitRepo, encoding: "utf8" }).status, 0);
  const subRepo = join(root, "sub-src");
  mkdirSync(subRepo, { recursive: true });
  writeFileSync(join(subRepo, "s.ts"), "export const s = 1;\n");
  assert.equal(spawnSync("git", ["init"], { cwd: subRepo, encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["add", "s.ts"], { cwd: subRepo, encoding: "utf8" }).status, 0);
  assert.equal(
    spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "sub"], {
      cwd: subRepo,
      encoding: "utf8",
    }).status,
    0,
  );
  const oid = spawnSync("git", ["rev-parse", "HEAD"], { cwd: subRepo, encoding: "utf8" }).stdout.trim();
  assert.equal(
    spawnSync("git", ["update-index", "--add", "--cacheinfo", `160000,${oid},sub`], { cwd: gitRepo, encoding: "utf8" }).status,
    0,
  );
  if (!plantSymlink(t, outside, join(gitRepo, "sub"), "dir")) return;

  const walked = walkDir(gitRepo, undefined, { followSubmodules: true });
  assert.equal(walked.some((p) => p.endsWith("secret.ts")), false);
});

function writeBuildFixture(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "deploy", "k8s-ok"), { recursive: true });
  mkdirSync(join(repo, "deploy", "k8s-bad"), { recursive: true });
  writeFileSync(
    join(repo, "deploy", "k8s-ok", "kustomization.yaml"),
    "resources:\n  - d.yaml\nconfigMapGenerator:\n  - name: app-cfg\n    literals:\n      - K=v\n",
  );
  writeFileSync(
    join(repo, "deploy", "k8s-ok", "d.yaml"),
    "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\nspec:\n  template:\n    metadata:\n      labels:\n        app: app\n    spec:\n      containers:\n        - name: app\n          image: nginx\n          envFrom:\n            - configMapRef:\n                name: app-cfg\n",
  );
  writeFileSync(join(repo, "deploy", "k8s-bad", "kustomization.yaml"), "resources:\n  - missing.yaml\n  - evil.yaml\n");
  writeFileSync(
    join(repo, "src", "entry.ts"),
    [
      'import { missing } from "../\\\\0.0.0.0\\\\share\\\\evil";',
      'import { outside } from "../../outside";',
      'import { linked } from "./netlink";',
      'import { linked2 } from "./netlink2";',
      'import { viaSub } from "./viasub";',
      'import { symdir } from "./symdir/evil";',
      'import { nul } from "./bad\\0file";',
      'import { loop } from "./ts-loop-a";',
      'import { dangle } from "./ts-dangle";',
      'import { ok } from "./local";',
      'import { okSym } from "./local-sym";',
      "export function run() { return missing() + outside() + linked() + linked2() + viaSub() + symdir() + nul() + loop() + dangle() + ok() + okSym(); }",
    ].join("\n"),
  );
  writeFileSync(join(repo, "src", "local.d.ts"), "export declare function ok(): number;\n");
  writeFileSync(join(repo, "deploy", "local.sh"), "echo ok\n");
  writeFileSync(
    join(repo, "deploy", "docker-compose.yml"),
    "services:\n  app:\n    volumes:\n      - ./local.sh:/local.sh\n      - ./sym.sh:/sym.sh\n      - ./sym2.sh:/sym2.sh\n      - ./viasub.sh:/viasub.sh\n      - ./symdir/secret.sh:/sec.sh\n      - ./loop-a.sh:/loop.sh\n",
  );
}

function plantBuildLinks(t: TestContext, repo: string): boolean {
  return [
    plantSymlink(t, "\\\\0.0.0.0\\share\\srcsub", join(repo, "src", "symdir"), "dir"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\depsub", join(repo, "deploy", "symdir"), "dir"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\netlink.d.ts", join(repo, "src", "netlink.d.ts"), "file"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\hop2.d.ts", join(repo, "src", "hop2.d.ts"), "file"),
    plantSymlink(t, "hop2.d.ts", join(repo, "src", "netlink2.d.ts"), "file"),
    plantSymlink(t, join("symdir", "evil.d.ts"), join(repo, "src", "viasub.d.ts"), "file"),
    plantSymlink(t, "local.d.ts", join(repo, "src", "local-sym.d.ts"), "file"),
    plantSymlink(t, join(repo, "src", "ts-loop-b.d.ts"), join(repo, "src", "ts-loop-a.d.ts"), "file"),
    plantSymlink(t, join(repo, "src", "ts-loop-a.d.ts"), join(repo, "src", "ts-loop-b.d.ts"), "file"),
    plantSymlink(t, join(repo, "src", "missing-target.d.ts"), join(repo, "src", "ts-dangle.d.ts"), "file"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\sym.sh", join(repo, "deploy", "sym.sh"), "file"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\hop2.sh", join(repo, "deploy", "hop2.sh"), "file"),
    plantSymlink(t, "hop2.sh", join(repo, "deploy", "sym2.sh"), "file"),
    plantSymlink(t, join("symdir", "evil.sh"), join(repo, "deploy", "viasub.sh"), "file"),
    plantSymlink(t, join(repo, "deploy", "loop-b.sh"), join(repo, "deploy", "loop-a.sh"), "file"),
    plantSymlink(t, join(repo, "deploy", "loop-a.sh"), join(repo, "deploy", "loop-b.sh"), "file"),
    plantSymlink(t, "\\\\0.0.0.0\\share\\evil.yaml", join(repo, "deploy", "k8s-bad", "evil.yaml"), "file"),
  ].every(Boolean);
}

test("buildGraph safely skips 1-hop, 2-hop, and intermediate-dir network symlinks in deploy/ts resolution", async (t) => {
  const repo = tmpRepo("net-build");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeBuildFixture(repo);
  const ok = plantBuildLinks(t, repo);

  const built = await buildGraph(repo, { force: true });
  const graph = readGraph(built.graphPath);
  assert.equal(
    graph.edges.some(
      (e) => e.source === "deploy/k8s-ok/d.yaml#Deployment/default/app" && e.target === "deploy/k8s-ok/kustomization.yaml#configMapGenerator:app-cfg",
    ),
    true,
  );
  const unresolved = graph.unresolvedCalls ?? [];
  assert.equal(unresolved.some((c) => c.name === "missing" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "outside" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "nul" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "ok" && c.file === "src/local.d.ts"), true);
  if (ok) {
    assert.equal(unresolved.some((c) => c.name === "linked" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "linked2" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "viaSub" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "symdir" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "loop" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "dangle" && c.file !== undefined), false);
    assert.equal(unresolved.some((c) => c.name === "okSym" && c.file === "src/local-sym.d.ts"), true);
  }
});

function withFsProbes(body: (probed: string[]) => void): void {
  const real = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    readFileSync: fs.readFileSync,
  };
  const probed: string[] = [];
  const mocks = [
    mock.method(fs, "existsSync", (p: fs.PathLike) => { probed.push(String(p)); return real.existsSync(p); }),
    mock.method(fs, "statSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => { probed.push(String(p)); return real.statSync(p, opts); }),
    mock.method(fs, "readFileSync", ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p !== "number") probed.push(String(p));
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync),
  ];
  try {
    syncBuiltinESMExports();
    body(probed);
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
}

function assertNoUncProbes(probed: string[]): void {
  assert.equal(
    probed.some((p) => p.includes("0.0.0.0") || p.startsWith("\\\\") || p.startsWith("//")),
    false,
    `unexpected UNC probes: ${JSON.stringify(probed)}`,
  );
}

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

function gitOk(cwd: string, args: string[]): void {
  assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0);
}

function setupNestedWalkFixture(root: string): { outside: string; parent: string; subUncSym: string; nestedSym: string } {
  const outside = join(root, "outside");
  mkdirSync(join(outside, ".git", "objects"), { recursive: true });
  mkdirSync(join(outside, ".git", "refs"), { recursive: true });
  writeFileSync(join(outside, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");

  const parent = join(root, "parent");
  mkdirSync(parent, { recursive: true });
  writeFileSync(join(parent, "root.ts"), "export const r = 1;\n");
  gitOk(parent, ["init", "-q"]);
  gitOk(parent, ["add", "root.ts"]);
  gitOk(parent, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "root"]);

  const nestedOk = join(parent, "nested-ok");
  mkdirSync(nestedOk, { recursive: true });
  writeFileSync(join(nestedOk, "ok.ts"), "export const ok = 1;\n");
  gitOk(nestedOk, ["init", "-q"]);
  gitOk(nestedOk, ["add", "ok.ts"]);

  const nestedUncFile = join(parent, "nested-unc-file");
  mkdirSync(nestedUncFile, { recursive: true });
  writeFileSync(join(nestedUncFile, ".git"), "gitdir: \\\\0.0.0.0\\share\\git\n");
  writeFileSync(join(nestedUncFile, "unc-file.ts"), "export const u = 1;\n");

  const nestedUncCommon = join(parent, "nested-unc-common");
  const commonGit = join(root, "nested-common-git");
  mkdirSync(nestedUncCommon, { recursive: true });
  mkdirSync(commonGit, { recursive: true });
  writeFileSync(join(commonGit, "commondir"), "\\\\0.0.0.0\\share\\.git\n");
  writeFileSync(join(nestedUncCommon, ".git"), `gitdir: ${commonGit}\n`);
  writeFileSync(join(nestedUncCommon, "unc-common.ts"), "export const c = 1;\n");
  gitOk(parent, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,nested-unc-common"]);

  gitOk(parent, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,sub-unc-sym"]);
  const subUncSym = join(parent, "sub-unc-sym");
  mkdirSync(subUncSym, { recursive: true });
  writeFileSync(join(subUncSym, "sub-file.ts"), "export const s = 1;\n");
  const nestedSym = join(parent, "nested-sym");
  mkdirSync(nestedSym, { recursive: true });
  writeFileSync(join(nestedSym, "nested-sym.ts"), "export const n = 1;\n");
  return { outside, parent, subUncSym, nestedSym };
}

test("walkDir skips nested repos with UNC gitdir pointers or symlinked .git without probing UNC", (t) => {
  const root = tmpRepo("net-nested-git");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { outside, parent, subUncSym, nestedSym } = setupNestedWalkFixture(root);

  withFsProbes((probed) => {
    const walkedBase = walkDir(parent, undefined, { followSubmodules: true, followNestedRepos: true });
    assert.equal(walkedBase.some((p) => p.endsWith("root.ts")), true);
    assert.equal(walkedBase.some((p) => p.endsWith("ok.ts")), true);
    assert.equal(walkedBase.some((p) => p.endsWith("unc-file.ts") || p.endsWith("unc-common.ts")), false);
    assert.equal(probed.some((p) => p.includes("nested-unc")), false, `unexpected probes: ${JSON.stringify(probed)}`);

    const hasUncSubSym = plantSymlink(t, "\\\\0.0.0.0\\share\\git", join(subUncSym, ".git"), "dir");
    const hasNestedSym = hasUncSubSym && plantSymlink(t, join(outside, ".git"), join(nestedSym, ".git"), "dir");
    if (hasUncSubSym) {
      const walkedSym = walkDir(parent, undefined, { followSubmodules: true, followNestedRepos: true });
      assert.equal(walkedSym.some((p) => p.endsWith("sub-file.ts")), false);
      if (hasNestedSym) assert.equal(walkedSym.some((p) => p.endsWith("nested-sym.ts")), false);
      assert.equal(probed.some((p) => p.includes("sub-unc-sym") || p.includes("nested-sym")), false, `unexpected probes: ${JSON.stringify(probed)}`);
    }
  });
});
