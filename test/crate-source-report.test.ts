import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatCrateSourceText, resolveCrateSource } from "../src/graph/crate-source.js";

test("crate-source text reports cached paths, missing versions and truncated matches", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gg-crate-report-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const cargoHome = join(repo, "cargo");
  const crate = join(cargoHome, "registry/src/local-example/example-1.0.0");
  const index = join(cargoHome, "registry/index/local-example/.git");
  mkdirSync(crate, { recursive: true });
  mkdirSync(index, { recursive: true });
  writeFileSync(join(crate, "Cargo.toml"), '[package]\nname = "example"\nversion = "1.0.0"\n');
  writeFileSync(join(index, "config"), '[remote "origin"]\n\turl = https://example.invalid/index.git\n');
  const packages = Array.from(
    { length: 17 },
    (_, patch) => `[[package]]\nname = "example"\nversion = "1.0.${patch}"\nsource = "registry+https://example.invalid/index"\n`,
  );
  writeFileSync(join(repo, "Cargo.lock"), `version = 4\n${packages.join("\n")}`);

  const report = resolveCrateSource({ crateName: "example", repo, cargoHome });
  assert.equal(report.matches.length, 16);
  assert.equal(report.truncated, 1);
  const lines = formatCrateSourceText(report).split("\n");
  assert.equal(lines[0], `example 1.0.0 (registry, Cargo.lock) → ${realpathSync(crate)}`);
  assert.match(lines[1], /^⚠ example 1\.0\.1 \(registry, Cargo\.lock\): .+/);
  assert.equal(lines[16], "… and 1 more match(es)");
  assert.equal(lines[17], "");
});
