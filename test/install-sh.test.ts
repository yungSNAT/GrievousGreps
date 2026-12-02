/**
 * Static security/format checks for `install.sh` (all platforms) and full
 * offline POSIX execution of `scripts/test-install.sh` (Linux and macOS).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installShPath = join(root, "install.sh");
const testInstallShPath = join(root, "scripts", "test-install.sh");

test("install.sh and scripts/test-install.sh keep LF line endings and POSIX strict mode", () => {
  for (const file of [installShPath, testInstallShPath]) {
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes("\r"), false, `${file} must use LF line endings`);
    assert.ok(raw.startsWith("#!/bin/sh\n"), `${file} must start with #!/bin/sh`);
    assert.match(raw, /^set -eu$/m, `${file} must set -eu`);
  }
});

test("install.sh enforces HTTPS, SHA-256 verification and safe tar inspection", () => {
  const src = readFileSync(installShPath, "utf8");
  const readme = readFileSync(join(root, "README.md"), "utf8");
  assert.match(src, /^main "\$@"$/m, "install.sh must execute main on its final line");
  const codeLines = src
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const codeWithoutQuotedProse = codeLines
    .replace(/'[^']*'|"([^"$`\\]|\\.|\$(?!\())*"/g, "''")
    .replace(/command -v curl\b/g, "");
  const allCurlCalls = codeWithoutQuotedProse.match(/\bcurl\b/g) ?? [];
  const curlCalls = codeLines.match(/(?:^|[!\s;|&(])curl -q --proto '=https' --proto-redir '=https' --tlsv1\.2\b/gm) ?? [];
  assert.ok(curlCalls.length >= 2, "install.sh must invoke curl with -q and HTTPS/TLS 1.2 flags");
  assert.equal(curlCalls.length, allCurlCalls.length, "every curl call in install.sh must pass -q first with HTTPS/TLS 1.2 flags");
  const readmeBootstrap = readme.match(/curl -q --proto '=https' --proto-redir '=https' --tlsv1\.2 -fsSL https:\/\/raw\.githubusercontent\.com\/yungSNAT\/GrievousGreps\/main\/install\.sh/g) ?? [];
  assert.equal(readmeBootstrap.length, 2, "both README bootstrap commands must pass -q and HTTPS/TLS 1.2 flags");
  assert.match(src, /GIT_ALLOW_PROTOCOL=https/);
  assert.match(src, /unset GIT_SSL_NO_VERIFY/);
  assert.match(src, /git -c http\.sslVerify=true clone/);
  assert.match(src, /length\(found\) == 64 && found ~ \/\^\[0-9a-f\]\+\$\//);
  assert.match(src, /tar -tzf "\$archive" <\/dev\/null >"\$tar_list"/);
  assert.match(src, /tar -tvzf "\$archive" <\/dev\/null >"\$tar_verbose"/);
  assert.match(src, /grep -Eq '\^\[\^-d\]' "\$tar_verbose"/);
});

const onPosix = { skip: process.platform === "win32" ? "POSIX shell installer tests run on Linux and macOS" : false };

test("scripts/test-install.sh passes offline on POSIX hosts", onPosix, () => {
  const run = spawnSync("sh", [testInstallShPath], {
    cwd: root,
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
