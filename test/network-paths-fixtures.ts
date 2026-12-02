import type { TestContext } from "node:test";
import { symlinkSync } from "node:fs";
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
