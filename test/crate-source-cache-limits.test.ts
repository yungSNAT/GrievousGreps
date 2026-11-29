import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveCrateSource } from "../src/graph/crate-source.js";

const version = "1.2.3";
const origin = "https://example.invalid/alpha";
const revision = "abcdef1234567890abcdef1234567890abcdef12";
const shortRevision = revision.slice(0, 7);

const fixtures = [
  {
    kind: "registry",
    label: "registry index",
    parents: ["registry", "src"],
    crate: ["index.crates.io-example", `alpha-${version}`],
    limit: 64,
    source: "registry+https://github.com/rust-lang/crates.io-index",
  },
  {
    kind: "git",
    label: "git checkout",
    parents: ["git", "checkouts"],
    crate: ["alpha-example", shortRevision, "alpha"],
    limit: 128,
    source: `git+${origin}#${revision}`,
  },
];

for (const { kind, label, parents, crate, limit, source } of fixtures) {
  test(`crate-source ${kind} cache distinguishes a missing cache from the scan limit`, (t) => {
    const repo = mkdtempSync(join(tmpdir(), "gg-crate-cache-limit-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const cargoHome = join(repo, "cargo-home");
    const cache = join(cargoHome, ...parents);
    const crateDir = join(cache, ...crate);
    writeFileSync(join(repo, "Cargo.lock"), `version = 4\n[[package]]\nname = "alpha"\nversion = "${version}"\nsource = "${source}"\n`);

    const lookup = () => resolveCrateSource({ crateName: "alpha", repo, cargoHome }).matches[0];
    const missing = lookup();
    assert.equal(missing.status, "not_cached");
    assert.equal(missing.path, undefined);

    mkdirSync(crateDir, { recursive: true });
    writeFileSync(join(crateDir, "Cargo.toml"), `[package]\nname = "alpha"\nversion = "${version}"\n`);
    if (kind === "git") {
      const git = join(crateDir, "..", ".git");
      mkdirSync(git);
      writeFileSync(join(git, "HEAD"), `${revision}\n`);
      writeFileSync(join(git, "config"), `[remote "origin"]\n\turl = ${origin}\n`);
    }
    for (let i = 1; i < limit; i++) mkdirSync(join(cache, `other-${i}`));

    const atLimit = lookup();
    assert.equal(atLimit.status, "found");
    assert.equal(atLimit.path, realpathSync(crateDir));

    mkdirSync(join(cache, "overflow"));
    const overflow = lookup();
    assert.equal(overflow.status, "budget_exhausted");
    assert.equal(overflow.hint, `${label} directory count under ${cache} exceeds ${limit}`);
    assert.equal(overflow.path, undefined);
  });
}
