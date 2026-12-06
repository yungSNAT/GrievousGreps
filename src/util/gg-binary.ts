/**
 * The one place a `gg-*` binary (rust/<name>) is found before trail runs it.
 *
 * First match wins: `TRAIL_<NAME>_BIN` (`TRAIL_DOCS_BIN` for gg-docs), for
 * development and taken as named, but only as an absolute path, so it never
 * means a file in the folder trail is run in; else `bin/<name>` in this
 * install, which a release archive carries and `npm run build:native` writes.
 * That copy must report this trail's own version, commit included, so it came
 * from the same build. A binary that is only on PATH is never run: the answer
 * is always an absolute path. A `--version` that hangs is stopped after
 * `timeoutMs`.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { brand } from "../brand.js";
import { spawnSync } from "./program.js";

export function findGgBinary(
  name: string,
  pkgRoot: string,
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  timeoutMs = 10_000,
): { bin: string } | { error: string } {
  const variable = `TRAIL_${name.replace(/^gg-/, "").toUpperCase()}_BIN`;
  const named = env[variable];
  if (named && !isAbsolute(named)) return { error: `✗ ${variable} must be an absolute path: ${named}` };
  if (named) return existsSync(named) ? { bin: resolve(named) } : { error: `✗ ${variable} names no file: ${named}` };
  const bin = resolve(join(pkgRoot, "bin", platform === "win32" ? `${name}.exe` : name));
  const fix = [
    "  Install a release with install.sh (see the README's Install section), which carries it,",
    "  or in a checkout run: npm run build && npm run build:native (needs a Rust toolchain),",
    `  or set ${variable} to a ${name} binary.`,
  ].join("\n");
  if (!existsSync(bin)) return { error: `✗ ${brand()} needs ${name}, and ${bin} is missing.\n${fix}` };
  const run = spawnSync(bin, ["--version"], { encoding: "utf8", windowsHide: true, timeout: timeoutMs });
  const said = run.status === 0 ? run.stdout.trim() : "";
  if (said === `${name} ${version}`) return { bin };
  const why = run.error ? ` (${run.error.message})` : "";
  return { error: `✗ ${bin} reports "${said || "nothing"}"${why}, but ${brand()} is ${version}: they must come from the same build.\n${fix}` };
}
