/**
 * `trail docs` / `graft docs`: ranked search over a repository's Markdown and
 * text, answered by the gg-docs binary built from `rust/gg-docs`.
 *
 * This module finds the binary and runs it. Text answers pass through
 * untouched, so the binary's formatter is the only one. A `--json` answer is
 * one object whose `protocol` must equal {@link DOCS_PROTOCOL}, and every call
 * passes `--protocol` too, so a binary speaking another version refuses before
 * it reads anything. Nothing here touches the network: util/gg-binary.ts finds
 * the binary.
 */
import { spawnSync } from "../util/program.js";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { brand, tag } from "../brand.js";
import { checkoutRoot } from "../notes/home.js";
import { findGgBinary } from "../util/gg-binary.js";

/** The `--json` protocol this CLI reads; gg-docs bumps it on any incompatible change. */
export const DOCS_PROTOCOL = 1;

/**
 * The folder to search: the one named, else the enclosing git checkout, else
 * here. Either is refused when it is the home folder or a drive's root (a
 * dotfiles checkout can be either), where the index would take in everything
 * beneath it; `--root` still allows it.
 */
export function docsRoot(
  named: string | undefined,
  cwd: string = process.cwd(),
  home: string = homedir(),
): { root: string; note?: string } | { error: string } {
  if (named !== undefined) return { root: resolve(named) };
  const here = resolve(cwd);
  const repo = checkoutRoot(here);
  const root = repo ?? here;
  if (root === resolve(home) || dirname(root) === root) {
    return { error: `✗ ${root} is the home folder or a drive's root, and searching it would index everything under it.\n  cd into a repository, or name the folder with --root.` };
  }
  if (repo !== null && repo !== here) return { root, note: `${tag()} docs: searching the whole checkout at ${repo}` };
  return { root };
}

/** Why a `--json` answer cannot be trusted, or undefined when it can. */
export function envelopeProblem(stdout: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return "✗ gg-docs did not answer with JSON";
  }
  const protocol = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { protocol?: unknown }).protocol : undefined;
  if (protocol === DOCS_PROTOCOL) return undefined;
  return `✗ gg-docs answered in protocol ${protocol === undefined ? "(none)" : String(protocol)}, but ${brand()} reads protocol ${DOCS_PROTOCOL}: install the gg-docs that matches this checkout`;
}

export type DocsCommand =
  | { sub: "search"; query: string[]; limit?: string; json?: boolean }
  | { sub: "get"; path: string; from?: string; lines?: string }
  | { sub: "status" | "update"; json?: boolean };

/** The binary's arguments. Words and paths go after `--`, so one starting with `-` stays a word. */
export function docsArgs(c: DocsCommand, root: string): string[] {
  const head = ["--protocol", String(DOCS_PROTOCOL), "--root", root, c.sub];
  switch (c.sub) {
    case "search":
      return [...head, ...(c.limit ? ["-n", c.limit] : []), ...(c.json ? ["--json"] : []), "--", ...c.query];
    case "get":
      return [...head, ...(c.from ? ["--from", c.from] : []), ...(c.lines ? ["--lines", c.lines] : []), "--", c.path];
    default:
      return [...head, ...(c.json ? ["--json"] : [])];
  }
}

/** The first count option that is not a positive whole number, as an error line. */
function badCount(c: DocsCommand): string | undefined {
  const counts: [string, string | undefined][] =
    c.sub === "search" ? [["--limit", c.limit]] : c.sub === "get" ? [["--from", c.from], ["--lines", c.lines]] : [];
  for (const [flag, value] of counts) {
    if (value !== undefined && !/^[1-9]\d*$/.test(value)) return `✗ ${flag} must be a positive whole number, got "${value}"`;
  }
  return undefined;
}

/** Runs one docs command and returns the exit code: the binary's own, or 1 when it could not answer. */
export function runDocs(c: DocsCommand, opts: { root?: string; pkgRoot: string; version: string }): number {
  const bad = badCount(c);
  if (bad) {
    console.error(bad);
    return 1;
  }
  const found = findGgBinary("gg-docs", opts.pkgRoot, opts.version);
  if ("error" in found) {
    console.error(found.error);
    return 1;
  }
  const place = docsRoot(opts.root);
  if ("error" in place) {
    console.error(place.error);
    return 1;
  }
  const { root, note } = place;
  if (note) console.error(note);
  const json = c.sub !== "get" && c.json === true;
  const result = spawnSync(found.bin, docsArgs(c, root), {
    stdio: ["ignore", json ? "pipe" : "inherit", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    console.error(`✗ could not run ${found.bin}: ${result.error.message}`);
    return 1;
  }
  if (result.status !== 0) return result.status ?? 1;
  if (!json) return 0;
  const problem = envelopeProblem(result.stdout.toString("utf8"));
  if (problem) {
    console.error(problem);
    return 1;
  }
  process.stdout.write(result.stdout);
  return 0;
}
