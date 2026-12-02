import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveCrateSource } from "../src/graph/crate-source.js";

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "gg-crate-verification-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const cargoHome = join(repo, "cargo-home");
  const crateName = "render-core";
  const lock = (source: string) => writeFileSync(join(repo, "Cargo.lock"), [
    "version = 4", "[[package]]", `name = "${crateName}"`, 'version = "1.0.0"',
    `source = ${JSON.stringify(source)}`, "",
  ].join("\n"));
  const lookup = () => resolveCrateSource({ crateName, repo, cargoHome }).matches[0];
  return { cargoHome, lock, lookup };
}

test("crate-source reports invalid registry authorities from the lockfile", (t) => {
  const { lock, lookup } = fixture(t);
  const invalid = [
    "ftp://catalog.example.invalid/index",
    "https://[2001:db8::1/index",
    "https://[2001:db8::1]extra/index",
    "https://catalog[.example.invalid/index",
    "https://catalog.example.invalid:65536/index",
    "https://catalog.example.invalid:zero/index",
    "https://[bad]/index",
    "https://catalog..example.invalid/index",
    "https://catalog.example.invalid/index?version=1",
  ];
  for (const url of invalid) {
    const source = `registry+${url}`;
    lock(source);
    const match = lookup();
    assert.equal(match.status, "unresolved", url);
    assert.equal(match.source, source);
    assert.match(match.hint ?? "", /invalid registry URL/);
    assert.equal(match.path, undefined);
  }
});

test("crate-source matches equivalent IPv6 registry addresses", (t) => {
  const { cargoHome, lock, lookup } = fixture(t);
  const crate = join(cargoHome, "registry", "src", "local-index", "render-core-1.0.0");
  const index = join(cargoHome, "registry", "index", "local-index", ".git");
  mkdirSync(crate, { recursive: true });
  mkdirSync(index, { recursive: true });
  writeFileSync(join(crate, "Cargo.toml"), '[package]\nname = "render-core"\nversion = "1.0.0"\n');
  writeFileSync(join(index, "config"), '[remote "origin"]\n\turl = https://[2001:0db8::1]:8443/index.git\n');
  lock("registry+https://[2001:db8::1]:8443/index");

  const resolved = lookup();
  assert.equal(resolved.status, "found");
  assert.equal(resolved.path, realpathSync(crate));
});

test("crate-source requires a full commit SHA in a Git lockfile entry", (t) => {
  const { lock, lookup } = fixture(t);
  const source = "git+https://catalog.example.invalid/render";
  lock(source);
  const missing = lookup();
  assert.equal(missing.status, "unresolved");
  assert.match(missing.hint ?? "", /lacks a commit SHA/);
  assert.equal(missing.path, undefined);

  lock(`${source}#abcdef1`);
  const short = lookup();
  assert.equal(short.status, "unresolved");
  assert.match(short.hint ?? "", /40-char commit SHA/);
  assert.equal(short.path, undefined);
});

test("crate-source resolves a matching commit from Cargo checkout metadata", (t) => {
  const { cargoHome, lock, lookup } = fixture(t);
  const sha = "abcdef1234567890abcdef1234567890abcdef12";
  lock(`git+https://catalog.example.invalid/render#${sha}`);
  const checkout = join(cargoHome, "git", "checkouts", "render-fixture", sha.slice(0, 7));
  const manifest = join(checkout, "Cargo.toml");
  const metadata = join(checkout, ".cargo-vcs-info.json");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(manifest, '[package]\nname = "render-core"\nversion = "1.0.0"\n');
  writeFileSync(metadata, "{\n");
  const invalid = lookup();
  assert.equal(invalid.status, "unresolved");
  assert.match(invalid.hint ?? "", /lacks verifiable full commit SHA/);
  assert.equal(invalid.path, undefined);

  writeFileSync(metadata, JSON.stringify({ git: { sha1: sha } }));
  const verified = lookup();
  assert.equal(verified.status, "found");
  assert.equal(verified.path, realpathSync(checkout));
  assert.equal(verified.manifestPath, realpathSync(manifest));
});

test("crate-source verifies a separate Git directory and reports duplicate checkouts", (t) => {
  const { cargoHome, lock, lookup } = fixture(t);
  const sha = "a1".repeat(20);
  const gitRoot = join(cargoHome, "git");
  const gitDir = join(gitRoot, "db", "render-fixture");
  const checkout = join(gitRoot, "checkouts", "lamp-checkout", sha.slice(0, 7));
  const manifest = join(checkout, "Cargo.toml");
  const manifestText = '[package]\nname = "render-core"\nversion = "1.0.0"\n';
  mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(gitDir, "config"), '[remote "origin"]\n\turl = https://CATALOG.example.invalid/render.git/\n');
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/stable\n");
  writeFileSync(join(gitDir, "refs", "heads", "stable"), `${sha.toUpperCase()}\n`);
  writeFileSync(manifest, manifestText);
  lock(`git+https://catalog.example.invalid/render?branch=stable#${sha}`);

  const pointer = join(checkout, ".git");
  writeFileSync(pointer, " ".repeat(4097));
  const oversized = lookup();
  assert.equal(oversized.status, "budget_exhausted");
  assert.match(oversized.hint ?? "", /exceeds 4096 byte safety cap/);
  assert.equal(oversized.path, undefined);

  for (const directory of [relative(checkout, gitDir), gitDir]) {
    writeFileSync(pointer, `gitdir: ${directory}\n`);
    const verified = lookup();
    assert.equal(verified.status, "found");
    assert.equal(verified.path, realpathSync(checkout));
    assert.equal(verified.manifestPath, realpathSync(manifest));
  }

  const second = join(gitRoot, "checkouts", "second-checkout", sha.slice(0, 7));
  const nested = join(second, "crates", "renderer");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "Cargo.toml"), manifestText);
  writeFileSync(join(second, ".git"), `gitdir: ${gitDir}\n`);

  const ambiguous = lookup();
  assert.equal(ambiguous.status, "ambiguous");
  assert.match(ambiguous.hint ?? "", /multiple verified git checkouts/);
  assert.equal(ambiguous.path, undefined);
});
