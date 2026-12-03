import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveCrateSource } from "../src/graph/crate-source.js";

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "gg-crate-lockfile-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  return { repo, cargoHome: join(repo, "cargo"), crateName: "sample-crate" };
}

function lock(name: string, version: string): string {
  return `version = 4\n\n[[package]]\nname = "${name}"\nversion = "${version}"\n`;
}

test("an explicit lockfile selects its own crate instead of the root lockfile", (t) => {
  const opts = fixture(t);
  const pinned = join(opts.repo, "pinned");
  mkdirSync(pinned);
  writeFileSync(join(opts.repo, "Cargo.lock"), lock("sample-crate", "1.0.0"));
  writeFileSync(join(pinned, "Crates.lock"), lock("sample-crate", "2.0.0"));
  writeFileSync(join(pinned, "Cargo.toml"), '[package]\nname = "sample-crate"\nversion = "2.0.0"\n');

  assert.equal(resolveCrateSource(opts).matches[0].version, "1.0.0");
  for (const lockfile of [join("pinned", "Crates.lock"), join(pinned, "Crates.lock")]) {
    const [match] = resolveCrateSource({ ...opts, lockfile }).matches;
    assert.equal(match.lockfile, "pinned/Crates.lock");
    assert.equal(match.version, "2.0.0");
    assert.equal(match.status, "found");
    assert.equal(match.path, realpathSync(pinned));
  }
  for (const lockfile of ["pinned", join("pinned", "missing.lock")]) {
    assert.throws(() => resolveCrateSource({ ...opts, lockfile }), /lockfile .* is missing or escapes repository root/);
  }
});

test("workspace discovery filters the selected version before falling back to a normalised name", (t) => {
  const opts = fixture(t);
  assert.throws(() => resolveCrateSource(opts), /no Cargo\.lock found/);
  for (const [folder, name, version] of [
    ["a", "sample_crate", "2.0.0"],
    ["b", "sample-crate", "1.0.0"],
  ]) {
    mkdirSync(join(opts.repo, folder));
    writeFileSync(join(opts.repo, folder, "Cargo.lock"), lock(name, version));
  }

  const exact = resolveCrateSource(opts).matches;
  assert.deepEqual(exact.map(({ name, version, lockfile }) => [name, version, lockfile]), [
    ["sample-crate", "1.0.0", "b/Cargo.lock"],
  ]);
  const filtered = resolveCrateSource({ ...opts, version: "2.0.0" });
  assert.equal(filtered.versionFilter, "2.0.0");
  assert.deepEqual(filtered.matches.map(({ name, version, lockfile }) => [name, version, lockfile]), [
    ["sample_crate", "2.0.0", "a/Cargo.lock"],
  ]);
  assert.throws(
    () => resolveCrateSource({ ...opts, version: "3.0.0" }),
    /crate "sample-crate" version 3\.0\.0 not found in 2 Cargo\.lock file\(s\)/,
  );
});

test("empty and malformed lockfile entries keep their diagnostics distinct", (t) => {
  const opts = fixture(t);
  const file = join(opts.repo, "Cargo.lock");
  writeFileSync(file, "version = 4\n");
  assert.throws(() => resolveCrateSource(opts), /crate "sample-crate" not found in 1 Cargo\.lock file\(s\)/);

  writeFileSync(file, `${lock("sample-crate", "1.0.0")}\n[[package]]\nname = "sample-crate"\n`);
  assert.deepEqual(resolveCrateSource(opts).matches.map(({ version }) => version), ["1.0.0"]);

  writeFileSync(file, `${lock("sample-crate", "1.0.0")}source = 7\n`);
  assert.throws(() => resolveCrateSource(opts), /invalid non-string source field for crate "sample-crate"/);
});
