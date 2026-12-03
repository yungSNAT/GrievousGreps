import { mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

export function withFsProbes(body: (probed: string[], allProbed: string[]) => void): void {
  const real = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    readFileSync: fs.readFileSync,
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync,
    realpathNative: fs.realpathSync.native,
    openSync: fs.openSync,
  };
  const probed: string[] = [];
  const allProbed: string[] = [];
  const rec = (p: unknown, follow = true) => {
    const s = String(p);
    allProbed.push(s);
    if (follow) probed.push(s);
  };
  const mocks = [
    mock.method(fs, "existsSync", (p: fs.PathLike) => { rec(p); return real.existsSync(p); }),
    mock.method(fs, "statSync", (p: fs.PathLike, o?: fs.StatSyncOptions) => { rec(p); return real.statSync(p, o); }),
    mock.method(fs, "readFileSync", ((p: fs.PathOrFileDescriptor, ...r: unknown[]) => {
      if (typeof p !== "number") rec(p);
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...r);
    }) as typeof fs.readFileSync),
    mock.method(fs, "lstatSync", (p: fs.PathLike, o?: fs.StatSyncOptions) => { rec(p, false); return real.lstatSync(p, o); }),
    mock.method(fs.realpathSync, "native", ((p: fs.PathLike, o?: fs.ObjectEncodingOptions | BufferEncoding | null) => {
      rec(p); return real.realpathNative(p, o as never);
    }) as typeof real.realpathNative),
    mock.method(fs, "realpathSync", ((p: fs.PathLike, o?: fs.ObjectEncodingOptions | BufferEncoding | null) => {
      rec(p); return real.realpathSync(p, o as never);
    }) as typeof fs.realpathSync),
    mock.method(fs, "openSync", ((p: fs.PathLike, ...r: unknown[]) => {
      rec(p); return (real.openSync as (...a: unknown[]) => number)(p, ...r);
    }) as typeof fs.openSync),
  ];
  try {
    syncBuiltinESMExports();
    body(probed, allProbed);
    assertNoUncProbes(allProbed);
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

export function gitOk(cwd: string, args: string[]): void {
  assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0); // NOSONAR: test fixture runs the developer's git, as every other test does
}

export function initCleanRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "ok.ts"), "export const ok = 1;\n");
  gitOk(repo, ["init", "-q"]);
  return repo;
}
