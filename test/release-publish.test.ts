/**
 * `.github/scripts/publish-release.sh`, which the release workflow's publish job runs,
 * driven against a stub `gh`: it creates a draft when the tag has no release, uploads to
 * a draft, and refuses a published release or a failed lookup without uploading.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, ".github", "scripts", "publish-release.sh");
const onPosix = { skip: process.platform === "win32" ? "the publish job runs on Linux" : false };

const STUB_GH = `#!/bin/sh
printf '%s\\n' "$*" >>"$GH_LOG"
case "$1 $2" in
"release view")
	case "$GH_STATE" in
	none) echo 'release not found' >&2; exit 1 ;;
	draft) echo true ;;
	published) echo false ;;
	*) echo 'HTTP 502: Bad Gateway' >&2; exit 1 ;;
	esac
	;;
esac
`;

function publish(state: string) {
  const dir = mkdtempSync(join(tmpdir(), "gg-publish-"));
  try {
    const gh = join(dir, "gh");
    writeFileSync(gh, STUB_GH);
    chmodSync(gh, 0o755);
    const log = join(dir, "gh.log");
    writeFileSync(log, "");
    const run = spawnSync("sh", [script, "v1.2.3+gg", "owner/repo", "release/a.tar.gz", "release/SHA256SUMS"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GH_LOG: log, GH_STATE: state },
    });
    return { status: run.status, out: run.stdout + run.stderr, calls: readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("publish-release: no release for the tag creates a draft", onPosix, () => {
  const r = publish("none");
  assert.equal(r.status, 0, r.out);
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[1], /^release create v1\.2\.3\+gg release\/a\.tar\.gz release\/SHA256SUMS --repo owner\/repo --draft --verify-tag /);
});

test("publish-release: a draft release gets the files", onPosix, () => {
  const r = publish("draft");
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls.slice(1), ["release upload v1.2.3+gg release/a.tar.gz release/SHA256SUMS --repo owner/repo"]);
});

test("publish-release: a published release is refused and nothing is uploaded", onPosix, () => {
  const r = publish("published");
  assert.equal(r.status, 1);
  assert.match(r.out, /Release v1\.2\.3\+gg is already published; nothing was uploaded/);
  assert.equal(r.calls.length, 1);
});

test("publish-release: a failed lookup is refused, not taken for a missing release", onPosix, () => {
  const r = publish("error");
  assert.equal(r.status, 1);
  assert.match(r.out, /HTTP 502: Bad Gateway/);
  assert.match(r.out, /Could not look up the release for v1\.2\.3\+gg; nothing was uploaded/);
  assert.equal(r.calls.length, 1);
});
