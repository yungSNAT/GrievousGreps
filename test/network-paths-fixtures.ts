import { mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { ParsedSkill } from "../src/skills/types.js";

export const NETWORK_SAMPLES = [
  "\\\\0.0.0.0\\share\\evil.ts",
  "//0.0.0.0/share/evil.ts",
  "\\/0.0.0.0/share/evil.ts",
  "/\\0.0.0.0\\share\\evil.ts",
  "\\\\?\\UNC\\0.0.0.0\\share\\evil.ts",
  "\\\\.\\pipe\\evil",
  "\\??\\UNC\\0.0.0.0\\share\\evil.ts",
  "smb://0.0.0.0/share/evil.ts",
  "cifs://0.0.0.0/share/evil.ts",
  "nfs://0.0.0.0/share/evil.ts",
  "file://0.0.0.0/share/evil.ts",
];

export function plantSymlink(t: TestContext, target: string, link: string, type?: "dir" | "file"): boolean {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symlink creation requires elevated privilege on this Windows host");
      return false;
    }
    throw e;
  }
}

export function workflowSkill(trail = "s-000001"): ParsedSkill {
  return {
    name: "wide-test",
    description: "test",
    meta: { trail, scope: "personal", asks: "", version: "1" },
    steps: [{ n: 1, cmd: "gh workflow run deploy.yml", gated: null, bg: false, wait: false }],
    check: null,
    checkShows: null,
    ifFails: [],
    dontUse: "",
    params: [],
    hash: "sha256:x",
  };
}

export function withFsProbes(body: (probed: string[]) => void): void {
  const real = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    readFileSync: fs.readFileSync,
  };
  const probed: string[] = [];
  const mocks = [
    mock.method(fs, "existsSync", (p: fs.PathLike) => { probed.push(String(p)); return real.existsSync(p); }),
    mock.method(fs, "statSync", (p: fs.PathLike, opts?: fs.StatSyncOptions) => { probed.push(String(p)); return real.statSync(p, opts); }),
    mock.method(fs, "readFileSync", ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p !== "number") probed.push(String(p));
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync),
  ];
  try {
    syncBuiltinESMExports();
    body(probed);
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
}

export function assertNoUncProbes(probed: string[]): void {
  assert.equal(
    probed.some((p) => p.includes("0.0.0.0") || p.startsWith("\\\\") || p.startsWith("//")),
    false,
    `unexpected UNC probes: ${JSON.stringify(probed)}`,
  );
}
