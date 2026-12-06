/**
 * findGgBinary: the development override, the install's own bin/ copy and its
 * version check, and that a binary only on PATH is never chosen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGgBinary } from "../src/util/gg-binary.js";

const unix = { skip: process.platform === "win32" ? "a shell script stands in for the binary" : false };

function scratch(t: { after: (f: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "gg-binary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

/** A stand-in binary that prints `said` for --version and exits with `code`. */
function fake(path: string, said: string, code = 0): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho '${said}'\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("findGgBinary: TRAIL_<NAME>_BIN is taken as named, and a missing one is an error, not a fall-through", (t) => {
  const dir = scratch(t);
  const own = join(dir, "my-gg-docs");
  writeFileSync(own, "");
  fake(join(dir, "pkg", "bin", "gg-docs"), "gg-docs 1.0.0");
  assert.deepEqual(findGgBinary("gg-docs", join(dir, "pkg"), "1.0.0", { TRAIL_DOCS_BIN: own }), { bin: own });
  assert.deepEqual(findGgBinary("gg-query", join(dir, "pkg"), "1.0.0", { TRAIL_QUERY_BIN: join(dir, "nope") }), {
    error: `✗ TRAIL_QUERY_BIN names no file: ${join(dir, "nope")}`,
  });
});

test("findGgBinary: a relative TRAIL_<NAME>_BIN is refused, so nothing in the working folder runs", (t) => {
  const dir = scratch(t);
  fake(join(dir, "pkg", "bin", "gg-docs"), "gg-docs 1.0.0");
  for (const named of ["gg-docs", join(".", "gg-docs"), join("tools", "gg-docs")]) {
    assert.deepEqual(findGgBinary("gg-docs", join(dir, "pkg"), "1.0.0", { TRAIL_DOCS_BIN: named }), {
      error: `✗ TRAIL_DOCS_BIN must be an absolute path: ${named}`,
    });
  }
});

test("findGgBinary: none in bin/ names the path and every fix, and a binary on PATH is not used", (t) => {
  const dir = scratch(t);
  const onPath = join(dir, "path");
  fake(join(onPath, "gg-docs"), "gg-docs 1.0.0");
  fake(join(onPath, "gg-docs.exe"), "gg-docs 1.0.0");
  const found = findGgBinary("gg-docs", join(dir, "pkg"), "1.0.0", { PATH: onPath, Path: onPath });
  assert.ok("error" in found);
  assert.ok(found.error.includes(`gg-docs, and ${join(dir, "pkg", "bin", process.platform === "win32" ? "gg-docs.exe" : "gg-docs")} is missing`), found.error);
  assert.match(found.error, /install\.sh/);
  assert.match(found.error, /npm run build && npm run build:native/);
  assert.match(found.error, /set TRAIL_DOCS_BIN to a gg-docs binary/);
});

test("findGgBinary: bin/ is used when it reports this exact version, commit included", unix, (t) => {
  const dir = scratch(t);
  const bin = fake(join(dir, "bin", "gg-docs"), "gg-docs 0.28.0+gg.0123456789ab");
  assert.deepEqual(findGgBinary("gg-docs", dir, "0.28.0+gg.0123456789ab", {}), { bin });
  const exe = fake(join(dir, "bin", "gg-docs.exe"), "gg-docs 0.28.0+gg.0123456789ab");
  assert.deepEqual(findGgBinary("gg-docs", dir, "0.28.0+gg.0123456789ab", {}, "win32"), { bin: exe });
});

test("findGgBinary: a version mismatch or a failing --version is refused, not run", unix, (t) => {
  const dir = scratch(t);
  const bin = fake(join(dir, "bin", "gg-docs"), "gg-docs 0.28.0+gg.0123456789ab");
  const stale = findGgBinary("gg-docs", dir, "0.28.0+gg.ba9876543210", {});
  assert.ok("error" in stale);
  assert.ok(stale.error.startsWith(`✗ ${bin} reports "gg-docs 0.28.0+gg.0123456789ab", but `), stale.error);
  assert.match(stale.error, /is 0\.28\.0\+gg\.ba9876543210: they must come from the same build\./);
  assert.match(stale.error, /npm run build:native/);
  fake(bin, "gg-docs 0.28.0+gg.ba9876543210", 3);
  const failing = findGgBinary("gg-docs", dir, "0.28.0+gg.ba9876543210", {});
  assert.ok("error" in failing && failing.error.includes('reports "nothing", but'), JSON.stringify(failing));
});

test("findGgBinary: a binary that cannot start or hangs is refused with the reason", unix, (t) => {
  const dir = scratch(t);
  const bin = fake(join(dir, "bin", "gg-docs"), "gg-docs 1.0.0");
  chmodSync(bin, 0o644);
  const denied = findGgBinary("gg-docs", dir, "1.0.0", {});
  assert.ok("error" in denied && denied.error.includes('reports "nothing" (spawnSync'), JSON.stringify(denied));
  assert.match(denied.error, /EACCES/);
  writeFileSync(bin, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(bin, 0o755);
  const started = Date.now();
  const hung = findGgBinary("gg-docs", dir, "1.0.0", {}, "linux", 200);
  assert.ok(Date.now() - started < 10_000, "the --version probe was not stopped");
  assert.ok("error" in hung && hung.error.includes('reports "nothing" (spawnSync'), JSON.stringify(hung));
  assert.match(hung.error, /ETIMEDOUT/);
});

test("findGgBinary: a real program that is not this build is refused on every platform", (t) => {
  const dir = scratch(t);
  const exe = process.platform === "win32" ? "gg-docs.exe" : "gg-docs";
  mkdirSync(join(dir, "bin"));
  copyFileSync(process.execPath, join(dir, "bin", exe));
  const found = findGgBinary("gg-docs", dir, "0.28.0+gg", {});
  assert.ok("error" in found && found.error.includes(`reports "${process.version}"`), JSON.stringify(found));
});
