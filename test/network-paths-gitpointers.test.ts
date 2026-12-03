/**
 * Git pointer files (commondir and the `.git` file) are accepted only in a canonical form Git reads
 * byte for byte as preflight does; anything else makes hasSafeGitMetadata fail closed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpRepo } from "./helpers.js";
import { gitOk, initCleanRepo } from "./network-paths-fixtures.js";
import { hasSafeGitMetadata, walkDir } from "../src/ingest/fs.js";

const COMMIT = ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init"];

// Each value names another path to Git, which strips only trailing CRs and LFs.
const nonCanonical = (v: string) => [` ${v}\n`, `${v} \n`, `${v}\r\n`, `\t${v}\n`, `${v}\t\n`];

function assertPointer(file: string, value: string, checkout: string, prefix = ""): void {
  rmSync(file, { force: true }); // Windows refuses to overwrite the hidden .git file Git writes.
  for (const ok of [`${value}\n`, value]) {
    writeFileSync(file, `${prefix}${ok}`);
    assert.equal(hasSafeGitMetadata(checkout), true, JSON.stringify(ok));
  }
  for (const bad of nonCanonical(value)) {
    writeFileSync(file, `${prefix}${bad}`);
    assert.equal(hasSafeGitMetadata(checkout), false, JSON.stringify(bad));
  }
  writeFileSync(file, `${prefix}${value}\n`);
}

// The reported specimen: commondir " " names G/<space>, whose alternates reach an unscanned store.
function plantSpaceCommonDir(gitDir: string, outside: string): void {
  writeFileSync(join(gitDir, "commondir"), " \n");
  mkdirSync(join(gitDir, " ", "refs"), { recursive: true });
  mkdirSync(join(gitDir, " ", "objects", "info"), { recursive: true });
  writeFileSync(join(gitDir, " ", "objects", "info", "alternates"), `${outside}\n`);
}

test("hasSafeGitMetadata accepts only canonical commondir and gitdir pointers in a standalone repository (S2)", (t) => {
  const root = tmpRepo("net-gitptr-standalone");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  const gitDir = join(repo, ".git");
  assertPointer(join(gitDir, "commondir"), ".", repo);

  // A non-canonical pointer sends walkDir to its own walk, which keeps gitignored files.
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(repo, "ignored.ts"), "export const no = 1;\n");
  writeFileSync(join(gitDir, "commondir"), " .\n");
  assert.equal(walkDir(repo).some((f) => f.endsWith("ignored.ts")), true);
  rmSync(join(gitDir, "commondir"));

  // Undecodable bytes are refused even when the decoded name exists.
  mkdirSync(join(gitDir, "\uFFFD"));
  writeFileSync(join(gitDir, "commondir"), Buffer.from([0xff, 0x0a]));
  assert.equal(hasSafeGitMetadata(repo), false);
  rmSync(join(gitDir, "commondir"));

  if (process.platform !== "win32") {
    plantSpaceCommonDir(gitDir, join(root, "outside-objects"));
    assert.equal(hasSafeGitMetadata(repo), false);
  }

  const sepWt = join(root, "sep-wt");
  mkdirSync(sepWt);
  writeFileSync(join(sepWt, "ok.ts"), "export const ok = 1;\n");
  gitOk(sepWt, ["init", "-q", "--separate-git-dir", join(root, "sep.git")]);
  const dotGit = join(sepWt, ".git");
  const target = readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").replace(/\n$/, "");
  assertPointer(dotGit, target, sepWt, "gitdir: ");
  for (const bad of [`gitdir:${target}\n`, `gitdir:\t${target}\n`, `x\ngitdir: ${target}\n`]) {
    writeFileSync(dotGit, bad);
    assert.equal(hasSafeGitMetadata(sepWt), false, JSON.stringify(bad));
  }
});

test("hasSafeGitMetadata accepts only canonical commondir and gitdir pointers in a linked worktree (S2)", (t) => {
  const root = tmpRepo("net-gitptr-linked");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initCleanRepo(root, "repo");
  gitOk(repo, ["add", "ok.ts"]);
  gitOk(repo, COMMIT);
  const wt = join(root, "wt");
  gitOk(repo, ["worktree", "add", "-q", wt]);
  const linkedGitDir = join(repo, ".git", "worktrees", "wt");
  const commonDir = join(linkedGitDir, "commondir");
  assertPointer(commonDir, readFileSync(commonDir, "utf8").replace(/\n$/, ""), wt);

  const dotGit = join(wt, ".git");
  const target = readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").replace(/\n$/, "");
  assertPointer(dotGit, target, wt, "gitdir: ");

  if (process.platform !== "win32") {
    plantSpaceCommonDir(linkedGitDir, join(root, "outside-objects"));
    assert.equal(hasSafeGitMetadata(wt), false);
  }
});
