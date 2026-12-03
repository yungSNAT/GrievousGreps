import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveCrateSource } from "../src/graph/crate-source.js";
import { readCargoTargets } from "../src/graph/cargo-targets.js";

const version = "1.2.3";
const origin = "https://example.invalid/alpha";
const sha = "abcdef1234567890abcdef1234567890abcdef12";

const fixtures = [
  {
    kind: "registry cache",
    parents: ["cargo-home", "registry", "src", "index.crates.io-example"],
    member: `alpha-${version}`,
    source: 'source = "registry+https://github.com/rust-lang/crates.io-index"\n',
  },
  {
    kind: "git cache",
    parents: ["cargo-home", "git", "checkouts", "alpha-example", sha.slice(0, 7)],
    member: "alpha",
    source: `source = "git+${origin}#${sha}"\n`,
  },
  { kind: "path workspace", parents: [], member: "alpha", source: "" },
];

for (const { kind, parents, member, source } of fixtures) {
  test(`crate-source ${kind} reports malformed and oversized workspace manifests`, (t) => {
    const repo = mkdtempSync(join(tmpdir(), "gg-crate-workspace-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const cargoHome = join(repo, "cargo-home");
    const workspace = join(repo, ...parents);
    const crate = join(workspace, member);
    const manifest = join(workspace, "Cargo.toml");

    mkdirSync(crate, { recursive: true });
    writeFileSync(join(crate, "Cargo.toml"), '[package]\nname = "alpha"\nversion.workspace = true\n');
    writeFileSync(join(repo, "Cargo.lock"), `version = 4\n[[package]]\nname = "alpha"\nversion = "${version}"\n${source}`);
    if (kind === "git cache") {
      mkdirSync(join(workspace, ".git"));
      writeFileSync(join(workspace, ".git", "HEAD"), `${sha}\n`);
      writeFileSync(join(workspace, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`);
    }

    const lookup = () => resolveCrateSource({ crateName: "alpha", repo, cargoHome }).matches[0];
    writeFileSync(manifest, `[workspace]\nmembers = ["${member}"]\n[workspace.package]\nversion = "${version}"\n`);
    const found = lookup();
    assert.equal(found.status, "found");
    assert.equal(found.path, realpathSync(crate));

    writeFileSync(manifest, '[workspace]\ndescription = """\nunterminated\n');
    const malformed = lookup();
    assert.equal(malformed.status, "unresolved");
    assert.match(malformed.hint ?? "", /malformed workspace manifest/);
    assert.equal(malformed.path, undefined);

    writeFileSync(manifest, `#${"x".repeat(256 * 1024)}\n`);
    const oversized = lookup();
    assert.equal(oversized.status, "budget_exhausted");
    assert.match(oversized.hint ?? "", /exceeds 262144 byte safety cap/);
    assert.equal(oversized.path, undefined);
  });
}

test("Cargo manifests holding a 64-bit integer past 2^53 in their metadata still read, as Cargo reads them", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gg-crate-bigint-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const crate = join(repo, "alpha");
  const workspace = `[workspace]\nmembers = ["alpha"]\n[workspace.package]\nversion = "${version}"\n\n[workspace.metadata.release]\nbuild-id = 9223372036854775807\n`;
  const member = '[package]\nname = "alpha"\nversion.workspace = true\n\n[package.metadata.fuzz]\nseed = 9007199254740993\n';
  mkdirSync(crate, { recursive: true });
  writeFileSync(join(repo, "Cargo.toml"), workspace);
  writeFileSync(join(crate, "Cargo.toml"), member);
  // A stray key Cargo ignores in a lockfile is read past too.
  writeFileSync(join(repo, "Cargo.lock"), `version = 4\nstray = 9007199254740993\n[[package]]\nname = "alpha"\nversion = "${version}"\n`);
  const found = resolveCrateSource({ crateName: "alpha", repo, cargoHome: join(repo, "cargo-home") }).matches[0];
  assert.equal(found.status, "found", found.hint);
  assert.equal(found.path, realpathSync(crate));
  const errors: string[] = [];
  readCargoTargets(new Map([[".", workspace], ["alpha", member]]), errors);
  assert.deepEqual(errors, []);
});
