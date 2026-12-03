/**
 * Loose-object and alternate-store refusals for hasSafeGitMetadata (R9 B3a and B3b).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { gitOk, initCleanRepo, plantSymlink } from "./network-paths-fixtures.js";
import { hasSafeGitMetadata, walkDir } from "../src/ingest/fs.js";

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
