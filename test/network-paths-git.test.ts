/**
 * Security boundary tests for UNC/symlinked git metadata (`commondir`, `config`),
 * workspace/scope discovery and `buildGraph` import/deploy resolution (`R6396`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { plantSymlink, workflowSkill } from "./network-paths-fixtures.js";
import { buildGraph } from "../src/graph/build.js";
import { readGraph } from "../src/graph/write.js";
import { mainWorktreeRoot } from "../src/graph/seed.js";
import { walkDir } from "../src/ingest/fs.js";
import { discoverScopes, discoverWorkspaceChildren } from "../src/graph/scopes.js";
import { remoteKey, repoPlace } from "../src/notes/home.js";
import { refsStamp } from "../src/notes/branches.js";
import { gitOf, readSmall } from "../src/skills/anchors-git.js";
import { wideGone } from "../src/skills/anchors-wide.js";

test("git metadata readers skip UNC pointers and symlinked .git, commondir, and config entries", (t) => {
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

  const wideParent = join(root, "wide-parent");
  const wideSub = join(wideParent, "sub");
  const wideSymSub = join(wideParent, "sym-sub");
  mkdirSync(join(wideParent, ".git", "refs", "heads"), { recursive: true });
  mkdirSync(join(wideParent, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(wideParent, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/wide\n');
  writeFileSync(join(wideParent, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  writeFileSync(join(wideParent, ".git", "refs", "remotes", "origin", "main"), `${"a".repeat(40)}\n`);
  writeFileSync(join(wideParent, ".git", "refs", "heads", "main"), `${"a".repeat(40)}\n`);
  mkdirSync(wideSub, { recursive: true });
  writeFileSync(join(wideSub, ".git"), "gitdir: \\\\0.0.0.0\\share\\evil\n");
  const wideSkill = workflowSkill("s-000001");
  assert.deepEqual(wideGone(wideSkill, wideSub, {}, { scan: false }), []);
  mkdirSync(wideSymSub, { recursive: true });
  if (plantSymlink(t, join(wideParent, ".git"), join(wideSymSub, ".git"), "dir")) {
    assert.deepEqual(wideGone(wideSkill, wideSymSub, {}, { scan: false }), []);
  }

  const symRepo = join(root, "sym-git");
  const outsideMain = join(root, "outside-main");
  const outsideWorktreeGit = join(root, "outside-wt-git");
  mkdirSync(symRepo, { recursive: true });
  mkdirSync(join(outsideMain, ".git", "worktrees", "wt"), { recursive: true });
  writeFileSync(join(outsideMain, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/outside\n');
  writeFileSync(join(outsideMain, ".git", "worktrees", "wt", "commondir"), "../..\n");
  writeFileSync(outsideWorktreeGit, `gitdir: ${join(outsideMain, ".git", "worktrees", "wt")}\n`);
  const realWt = join(root, "real-wt");
  mkdirSync(realWt, { recursive: true });
  writeFileSync(join(realWt, ".git"), `gitdir: ${join(outsideMain, ".git", "worktrees", "wt")}\n`);
  assert.equal(remoteKey(realWt)?.key, "github.com/example/outside");

  const emptyCommonWt = join(root, "empty-common-wt");
  const emptyCommonGit = join(root, "empty-common-git");
  mkdirSync(emptyCommonWt, { recursive: true });
  mkdirSync(emptyCommonGit, { recursive: true });
  writeFileSync(join(emptyCommonGit, "commondir"), "   \n");
  writeFileSync(join(emptyCommonWt, ".git"), `gitdir: ${emptyCommonGit}\n`);
  assert.equal(refsStamp(emptyCommonWt), "0");

  // Child with a malformed .git file inside a parent git checkout must stop instead of climbing.
  const nestedBadGit = join(wideParent, "bad-sub");
  mkdirSync(nestedBadGit, { recursive: true });
  writeFileSync(join(nestedBadGit, ".git"), "not-a-gitdir-line\n");
  assert.equal(gitOf(nestedBadGit), null);

  // Symlinked commondir and symlinked config pointing to UNC share must be refused.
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

  if (!plantSymlink(t, outsideWorktreeGit, join(symRepo, ".git"), "file")) return;
  assert.equal(readSmall(join(symRepo, ".git")), null);
  assert.equal(mainWorktreeRoot(symRepo), null);
  assert.equal(gitOf(symRepo), null);
  assert.equal(remoteKey(symRepo), null);
});

test("git metadata helpers handle relative gitdirs, malformed pointers, and .git directory symlinks", (t) => {
  const root = tmpRepo("net-git-meta-edge");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dirRepo = join(root, "dir-repo");
  mkdirSync(join(dirRepo, ".git", "refs", "heads"), { recursive: true });
  mkdirSync(join(dirRepo, ".git", "refs", "remotes", "origin"), { recursive: true });
  mkdirSync(join(dirRepo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dirRepo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/dir\n');
  writeFileSync(join(dirRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dirRepo, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  writeFileSync(join(dirRepo, ".git", "refs", "remotes", "origin", "main"), `${"a".repeat(40)}\n`);
  writeFileSync(join(dirRepo, ".git", "refs", "heads", "main"), `${"a".repeat(40)}\n`);
  writeFileSync(join(dirRepo, ".github", "workflows", "ci.yml"), "name: CI\n");
  assert.notEqual(refsStamp(dirRepo), "");

  const relWt = join(root, "rel-wt");
  mkdirSync(join(relWt, "actual-git", "refs", "heads"), { recursive: true });
  mkdirSync(join(relWt, "actual-git", "refs", "remotes", "origin"), { recursive: true });
  mkdirSync(join(relWt, ".github", "workflows"), { recursive: true });
  writeFileSync(join(relWt, "actual-git", "config"), '[remote "origin"]\n\turl = https://github.com/example/rel\n');
  writeFileSync(join(relWt, "actual-git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(relWt, "actual-git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  writeFileSync(join(relWt, "actual-git", "refs", "remotes", "origin", "main"), `${"b".repeat(40)}\n`);
  writeFileSync(join(relWt, "actual-git", "refs", "heads", "main"), `${"b".repeat(40)}\n`);
  writeFileSync(join(relWt, ".github", "workflows", "ci.yml"), "name: CI\n");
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

test("walkDir skips symlinked gitlinks, scopes skips symlinked package.json, and workspace skips multi-hop UNC children", (t) => {
  const root = tmpRepo("net-walk");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(repo, "apps", "web"), { recursive: true });
  mkdirSync(join(repo, "deep", "one", "two"), { recursive: true });
  mkdirSync(join(outside, ".git"), { recursive: true });
  writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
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

  const wsRoot = join(root, "ws");
  const wsHold = join(root, "ws-hold");
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(wsHold, { recursive: true });
  const hasWsUnc = plantSymlink(t, "\\\\0.0.0.0\\share\\child", join(wsRoot, "unc-child"), "dir");
  const hasWsHop2 = hasWsUnc && plantSymlink(t, "\\\\0.0.0.0\\share\\hop", join(wsHold, "hop2"), "dir");
  const hasWsHop1 = hasWsHop2 && plantSymlink(t, join(wsHold, "hop2"), join(wsRoot, "hop-child"), "dir");
  const hasWsVia = hasWsHop1 && plantSymlink(t, join(wsRoot, "unc-child", "target"), join(wsRoot, "via-child"), "dir");
  if (hasWsVia) {
    assert.deepEqual(discoverWorkspaceChildren(wsRoot), []);
  }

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

test("buildGraph safely skips 1-hop, 2-hop, and intermediate-dir network symlinks in deploy/ts resolution", async (t) => {
  const repo = tmpRepo("net-build");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "deploy", "k8s-ok"), { recursive: true });
  mkdirSync(join(repo, "deploy", "k8s-bad"), { recursive: true });
  writeFileSync(
    join(repo, "deploy", "k8s-ok", "kustomization.yaml"),
    "resources:\n  - d.yaml\nconfigMapGenerator:\n  - name: app-cfg\n    literals:\n      - K=v\n",
  );
  writeFileSync(
    join(repo, "deploy", "k8s-ok", "d.yaml"),
    [
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: app",
      "spec:",
      "  template:",
      "    metadata:",
      "      labels:",
      "        app: app",
      "    spec:",
      "      containers:",
      "        - name: app",
      "          image: nginx",
      "          envFrom:",
      "            - configMapRef:",
      "                name: app-cfg",
    ].join("\n"),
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
    [
      "services:",
      "  app:",
      "    volumes:",
      "      - ./local.sh:/local.sh",
      "      - ./sym.sh:/sym.sh",
      "      - ./sym2.sh:/sym2.sh",
      "      - ./viasub.sh:/viasub.sh",
      "      - ./symdir/secret.sh:/sec.sh",
      "      - ./loop-a.sh:/loop.sh",
    ].join("\n"),
  );

  const ok = [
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
