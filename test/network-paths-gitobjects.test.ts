/**
 * Loose-object, alternate-store and packed-object handling for hasSafeGitMetadata and ls-files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { gitOk, initCleanRepo, plantSymlink } from "./network-paths-fixtures.js";
import { GIT_SAFE_FLAGS, hasSafeGitMetadata, walkDir } from "../src/ingest/fs.js";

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

// The fallback walk ignores .gitignore, so leaving ignored.ts out proves Git produced the listing.
function assertGitWalk(repo: string): void {
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const no = 1;\n");
  const walked = walkDir(repo);
  assert.equal(walked.some((f) => f.endsWith("ok.ts")), true);
  assert.equal(walked.some((f) => f.endsWith("ignored.ts")), false);
}

const COMMIT = ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init"];

test("hasSafeGitMetadata accepts an alternates file only when it is empty or line feeds only, at every level (R9-B3b)", (t) => {
  const root = tmpRepo("net-gitmeta-altblank");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outsideStore = `${join(root, "outside-objects")}\n`;
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, COMMIT);
  const wt = join(root, "wt");
  gitOk(repo, ["worktree", "add", "-q", wt]);
  const objects = join(repo, ".git", "objects");
  const top = join(objects, "info", "alternates");
  const nestedInfo = join(objects, "store", "info");
  mkdirSync(join(objects, "info"), { recursive: true });
  mkdirSync(nestedInfo, { recursive: true });

  // The common directory serves both the main checkout and the linked worktree.
  for (const checkout of [repo, wt]) {
    for (const blank of ["", "\n", "\n\n"]) {
      writeFileSync(top, blank);
      writeFileSync(join(nestedInfo, "alternates"), blank);
      assert.equal(hasSafeGitMetadata(checkout), true, JSON.stringify(blank));
    }
    for (const named of [" \n", "\r\n", "\t", "#\n"]) {
      writeFileSync(top, named);
      assert.equal(hasSafeGitMetadata(checkout), false, JSON.stringify(named));
    }
    writeFileSync(top, "");
    writeFileSync(join(nestedInfo, "alternates"), outsideStore);
    assert.equal(hasSafeGitMetadata(checkout), false);
    writeFileSync(join(nestedInfo, "alternates"), "");
  }

  // The reported specimen: " " names objects/<space>, whose own alternates reach outside.
  if (process.platform !== "win32") {
    writeFileSync(top, " \n");
    mkdirSync(join(objects, " ", "info"), { recursive: true });
    writeFileSync(join(objects, " ", "info", "alternates"), outsideStore);
    assert.equal(hasSafeGitMetadata(repo), false);
    assert.equal(hasSafeGitMetadata(wt), false);
  }
});

test("hasSafeGitMetadata accepts repacked objects, a split commit-graph and a multi-pack-index (I3, I4)", (t) => {
  const root = tmpRepo("net-gitmeta-packed");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, COMMIT);
  gitOk(repo, ["repack", "-adq"]);
  gitOk(repo, ["commit-graph", "write", "--split", "--reachable"]);
  gitOk(repo, ["multi-pack-index", "write"]);
  const objects = join(repo, ".git", "objects");
  assert.equal(readdirSync(join(objects, "info", "commit-graphs")).some((n) => n.endsWith(".graph")), true);
  assert.equal(readdirSync(join(objects, "pack")).includes("multi-pack-index"), true);
  assert.equal(hasSafeGitMetadata(repo), true);
  assertGitWalk(repo);
});

test("the ls-files Git flags stop Git reading a multi-pack-index, so its pack names cannot escape (S1, I4)", (t) => {
  const root = tmpRepo("net-gitmeta-midx");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, COMMIT);
  gitOk(repo, ["repack", "-adq"]);
  const traversal = `pack-${"0".repeat(40)}.idx\0../../../../outside/pack-${"1".repeat(40)}.idx\0`;
  writeFileSync(join(repo, ".git", "objects", "pack", "multi-pack-index"), `XXXX${traversal}`);
  const readObject = (flags: string[]) =>
    spawnSync("git", [...flags, "cat-file", "-e", "HEAD:ok.ts"], { cwd: repo, encoding: "utf8" }); // NOSONAR: test fixture runs the developer's git, as every other test does
  const control = readObject([]);
  assert.notEqual(control.status, 0, "without the flag Git parses the planted multi-pack-index");
  assert.match(control.stderr, /multi-pack-index/);
  const guarded = readObject(GIT_SAFE_FLAGS);
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.doesNotMatch(guarded.stderr, /multi-pack-index/);
  assert.equal(hasSafeGitMetadata(repo), true);
  assertGitWalk(repo);
});
