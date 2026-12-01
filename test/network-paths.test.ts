/**
 * Security boundary tests for UNC and network paths (`R6396`): paths a repository
 * names or symlinks to must never cross onto UNC shares, network filesystems or
 * Windows device/drive-escape namespaces.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpRepo, viaShare } from "./helpers.js";
import { isNetworkPath } from "../src/util/paths.js";
import {
  copyFileInside,
  linkLeavingRoot,
  readFileInside,
  removeFileInside,
  resolveInside,
  streamFileInside,
  writeFileInside,
} from "../src/util/safe-fs.js";
import { canonicalWalkRoot, walkDir } from "../src/ingest/fs.js";
import { buildGraph } from "../src/graph/build.js";
import { readGraph } from "../src/graph/write.js";
import { mainWorktreeRoot } from "../src/graph/seed.js";
import { extractDeploy, under } from "../src/graph/deploy.js";
import { discoverScopes, discoverWorkspaceChildren } from "../src/graph/scopes.js";
import { containedRealpath } from "../src/graph/crate-source-fs.js";
import { resolveCrateSource } from "../src/graph/crate-source.js";
import { indexFreshness } from "../src/context/check.js";
import { fileReader } from "../src/blast/evidence.js";
import { remoteKey } from "../src/notes/home.js";
import { refsStamp } from "../src/notes/branches.js";
import { gitOf } from "../src/skills/anchors-git.js";
import { wideGone } from "../src/skills/anchors-wide.js";
import type { ParsedSkill } from "../src/skills/types.js";

const NETWORK_SAMPLES = [
  "\\\\0.0.0.0\\share\\evil.ts",
  "//0.0.0.0/share/evil.ts",
  "\\/0.0.0.0/share/evil.ts",
  "/\\0.0.0.0\\share\\evil.ts",
  "\\\\?\\UNC\\0.0.0.0\\share\\evil.ts",
  "\\\\.\\pipe\\evil",
  "\\??\\UNC\\0.0.0.0\\share\\evil.ts",
  "smb://0.0.0.0/share/evil.ts",
  "cifs://0.0.0.0/share/evil.ts",
  "nfs://0.0.0.0/share/evil.ts",
  "file://0.0.0.0/share/evil.ts",
];

function plantSymlink(t: TestContext, target: string, link: string, type?: "dir" | "file"): boolean {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symlink creation requires elevated privilege on this Windows host");
      return false;
    }
    throw e;
  }
}

test("safe-fs refuses UNC, mixed-slash, device and network-URL targets", (t) => {
  const repo = tmpRepo("net-safefs");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  assert.equal(isNetworkPath("\\\\?\\C:\\repo\\a.ts"), false);
  assert.equal(isNetworkPath("\\\\?\\C:"), false);
  assert.equal(isNetworkPath("file:///tmp/a.ts"), false);
  assert.equal(isNetworkPath("src/a.ts"), false);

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
  }
});

test("linkLeavingRoot and canonicalWalkRoot refuse UNC-targeted symlinks before resolving", (t) => {
  const repo = tmpRepo("net-symlinks");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  const link = join(repo, "share-link");
  if (!plantSymlink(t, "\\\\0.0.0.0\\share\\evil", link, "dir")) return;

  assert.equal(linkLeavingRoot(repo, join("share-link", "a.ts")), link);
  assert.throws(() => canonicalWalkRoot(link), /network symbolic link/i);
});

test("deploy under() and extractDeploy reject UNC, mixed-slash, device, drive and ./UNC escapes", () => {
  for (const sample of [
    ...NETWORK_SAMPLES,
    "./\\\\0.0.0.0\\share\\evil",
    "sub/../../\\\\0.0.0.0\\share\\evil",
    "C:\\Windows\\System32\\drivers\\etc\\hosts",
    "\\Windows\\System32",
  ]) {
    assert.equal(under(".", sample), null, `under(., ${JSON.stringify(sample)})`);
    assert.equal(under("deploy", sample), null, `under(deploy, ${JSON.stringify(sample)})`);
  }

  const docker = extractDeploy(
    "Dockerfile",
    "FROM alpine\nCOPY \\\\0.0.0.0\\share\\payload /app/\nCOPY ./src/ok.ts /app/\n",
    "dockerfile",
  );
  const copySources = docker.refs.filter((r) => r.to === "copy").map((r) => r.src);
  assert.deepEqual(copySources, ["src/ok.ts"]);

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

test("indexFreshness and fileReader refuse outside and network paths", (t) => {
  const root = tmpRepo("net-context");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, "repo");
  const contextDir = join(repo, "graft");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(repo, "src", "ok.ts"), "export const ok = 1;\n");
  writeFileSync(join(root, "outside.ts"), "secret\n");
  writeFileSync(
    join(contextDir, "manifest.json"),
    JSON.stringify({
      version: 1,
      model: "test",
      repoDigest: "0",
      files: [
        { path: "src/ok.ts", hash: "a" },
        { path: "../outside.ts", hash: "b" },
        { path: "\\\\0.0.0.0\\share\\evil.ts", hash: "c" },
      ],
      nodes: [],
    }),
  );

  assert.deepEqual(indexFreshness(repo, { contextDir }), { missing: 2, total: 3 });

  const read = fileReader(repo);
  assert.deepEqual(read("src/ok.ts"), ["export const ok = 1;", ""]);
  assert.equal(read("../outside.ts"), null);
  assert.equal(read("\\\\0.0.0.0\\share\\evil.ts"), null);
  assert.equal(read("//0.0.0.0/share/evil.ts"), null);
});

test("git metadata readers skip UNC gitdir/commondir pointers and symlinked .git entries", (t) => {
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
  const wideSkill: ParsedSkill = {
    name: "x",
    description: "",
    meta: { trail: "s-000001", scope: "personal", asks: "", version: "1" },
    steps: [{ n: 1, cmd: "gh workflow run deploy.yml", gated: null, bg: false, wait: false }],
    check: null,
    checkShows: null,
    ifFails: [],
    dontUse: "",
    params: [],
    hash: "sha256:x",
  };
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
  writeFileSync(
    join(outsideMain, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/example/outside\n',
  );
  writeFileSync(join(outsideMain, ".git", "worktrees", "wt", "commondir"), "../..\n");
  writeFileSync(outsideWorktreeGit, `gitdir: ${join(outsideMain, ".git", "worktrees", "wt")}\n`);
  if (!plantSymlink(t, outsideWorktreeGit, join(symRepo, ".git"), "file")) return;

  assert.equal(mainWorktreeRoot(symRepo), null);
  assert.equal(gitOf(symRepo), null);
  assert.equal(remoteKey(symRepo), null);
});

test("walkDir with followSubmodules skips a gitlink replaced by a symlink, and scopes skips symlinked package.json", (t) => {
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
  mkdirSync(wsRoot, { recursive: true });
  if (plantSymlink(t, "\\\\0.0.0.0\\share\\child", join(wsRoot, "unc-child"), "dir")) {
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
  assert.throws(
    () =>
      resolveCrateSource({
        crateName: "dep",
        repo,
        cargoHome,
        lockfile: "\\\\0.0.0.0\\share\\Cargo.lock",
      }),
    /escapes repository root/,
  );

  const report = resolveCrateSource({ crateName: "dep", repo, cargoHome });
  assert.equal(report.matches[0]?.status, "not_cached");
});

test("buildGraph safely skips UNC unresolved imports and network symlinks in deploy/ts resolution", async (t) => {
  const repo = tmpRepo("net-build");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "deploy"), { recursive: true });
  writeFileSync(
    join(repo, "src", "entry.ts"),
    [
      'import { missing } from "../\\\\0.0.0.0\\\\share\\\\evil";',
      'import { outside } from "../../outside";',
      'import { linked } from "./netlink";',
      'import { ok } from "./local";',
      "export function run() { return missing() + outside() + linked() + ok(); }",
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
    ].join("\n"),
  );

  const hasSymDts = plantSymlink(t, "\\\\0.0.0.0\\share\\netlink.d.ts", join(repo, "src", "netlink.d.ts"), "file");
  const hasSymSh = hasSymDts && plantSymlink(t, "\\\\0.0.0.0\\share\\sym.sh", join(repo, "deploy", "sym.sh"), "file");
  if (!hasSymDts || !hasSymSh) return;

  const built = await buildGraph(repo, { force: true });
  const graph = readGraph(built.graphPath);
  const unresolved = graph.unresolvedCalls ?? [];
  assert.equal(unresolved.some((c) => c.name === "missing" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "outside" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "linked" && c.file !== undefined), false);
  assert.equal(unresolved.some((c) => c.name === "ok" && c.file === "src/local.d.ts"), true);
});
