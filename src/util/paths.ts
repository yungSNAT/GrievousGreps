/**
 * Repo-relative paths, always posix.
 *
 * Every path graft stores — node ids, `node.path`, extract-cache keys, the
 * freshness fingerprint, the card manifest — is repo-relative and separated by
 * `/` on every platform. That is not cosmetic: the query layer parses these
 * strings with `/` as the separator, and does it by hand rather than through
 * `node:path`. `pathUnderPrefix` (`--in` scoping) tests
 * `startsWith(`${prefix}/`)`, `map`'s `dirKey` splits on `/` to cluster by
 * directory, `resolveSymbol` matches a filename query with
 * `endsWith("/" + query)`. Hand any of them a `src\gate.ts` and none of them
 * error — they match nothing, silently. On Windows that made every `--in`
 * report "nothing indexed under …" and made `map` emit one single-file
 * "directory" per file.
 *
 * So normalize once, here, where a path is *created*, instead of defensively at
 * each consumer — a consumer that forgets is a silent wrong answer, and there
 * are more consumers than producers.
 *
 * {@link toPosixPath} splits on the platform `sep`, never a literal `\`: a
 * posix filename may legitimately contain a backslash, and splitting on `"\\"`
 * would corrupt it. That also makes this module provably the identity function
 * on posix, which is what guarantees an existing Mac/Linux graph is byte-identical
 * across this change.
 */
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

/** Platform separators → `/`. Identity on posix. */
export function toPosixPath(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/**
 * `relative(from, to)`, normalized to posix — the canonical form of every path
 * graft stores. Use this rather than bare `relative` for anything that lands in
 * the graph, a cache key, or a manifest. Bare `relative` is still right for
 * text shown in the terminal, where a native separator is what the platform's
 * users expect.
 */
export function relPosix(from: string, to: string): string {
  return toPosixPath(relative(from, to));
}

/**
 * Trailing `/` off a repo-relative path, in linear time.
 *
 * The obvious `replace(/\/+$/, "")` is a polynomial-ReDoS shape — `\/+$` can begin
 * matching at any point inside a run of slashes, so a path ending in many slashes
 * and then anything else costs O(n²). CodeQL flags it (`js/polynomial-redos`), and
 * rightly: these inputs are a `--dir` or `--in` value rather than anything
 * attacker-controlled, but the ambiguity buys nothing and a loop is both faster
 * and plainer.
 */
export function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

/**
 * Normalize a user-supplied path prefix (`--in`) so it can be compared against
 * a stored `node.path`: posix separators, no leading `./`, no trailing
 * separator. Windows users type — and their shell's tab-completion produces —
 * `--in server\src\gpu`, so both separators have to reduce to the same prefix.
 */
export function normalizePathPrefix(p: string): string {
  let out = toPosixPath(p);
  while (out.startsWith("./")) out = out.slice(2);
  // Trailing separators only; a bare "/" normalizes to "" (match everything),
  // which is exactly how `pathUnderPrefix` reads an empty prefix.
  return stripTrailingSlashes(out);
}

/** Test files rarely answer "how does X work" / "where is Y" — they mirror the
 * real symbol's tokens, so a test can out-score the definition on a lexical tie
 * and land as the top hit (observed: an `ask` returning a `Test…` function first,
 * sending the agent to the wrong file). A multiplicative de-rank keeps tests in
 * the results (they still matter for "where are the tests") but below the real
 * definition. Covers Go (`_test.go`), JS/TS (`.test.` / `.spec.`), and test dirs.
 * `callers` uses it too, to quote no call line for a caller in a test. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\/|(_test|\.test|\.spec)\.[a-z]+$|(^|\/)(test_[^/]+|conftest)\.py$/i.test(path || "");
}

/** Whether `p` names a UNC share, Windows device/NT namespace or network-filesystem URL. */
export function isNetworkPath(p: string): boolean {
  const trimmed = p.trim();
  if (/^[\\/]{2}\?[\\/][A-Za-z]:(?:[\\/]|$)/.test(trimmed)) return false;
  return /^(?:[\\/]{2}|[\\/]\?\?[\\/]|(?:smb|cifs|nfs):\/\/|file:\/\/[^/\\])/i.test(trimmed);
}

/** Normalize `\\?\UNC\` (any slashes/casing) to `//` whilst preserving `\\?\C:\...`. */
export function normalizeUncPrefix(p: string): string {
  return /^[\\/]{2}\?[\\/]unc[\\/]/i.test(p) ? `//${p.slice(8).replaceAll("\\", "/")}` : p;
}

function isWinStyleUnc(t: string, pathSep: string): boolean {
  return pathSep === "\\"
    || t.startsWith("\\\\")
    || t.startsWith("\\/")
    || t.startsWith("/\\")
    || /^[\\/]{2}\?[\\/]unc[\\/]/i.test(t);
}

const BAD_UNC_SEG = new Set(["", ".", ".."]);

export function parseUncShare(p: string, pathSep: string = sep): { share: string; rest: string[] } | null {
  const t = p.trim();
  const norm = isWinStyleUnc(t, pathSep) ? normalizeUncPrefix(t).replaceAll("\\", "/") : t;
  if (!norm.startsWith("//")) return null;
  const body = norm.slice(2);
  const [server = "", share = "", ...tail] = body.split("/");
  if (BAD_UNC_SEG.has(server) || server === "?" || BAD_UNC_SEG.has(share)) return null;
  const rest: string[] = [];
  for (const seg of tail) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (rest.length === 0) return null;
      rest.pop();
    } else {
      rest.push(seg);
    }
  }
  return { share: `${server.toLowerCase()}/${share.toLowerCase()}`, rest };
}

export function sameShareParts(base: string, target: string, pathSep: string = sep): string[] | null {
  const b = parseUncShare(base, pathSep);
  const t = parseUncShare(target, pathSep);
  if (!b || !t || b.share !== t.share || t.rest.length < b.rest.length) return null;
  const eq = pathSep === "\\"
    ? (a: string, c: string) => a.toLowerCase() === c.toLowerCase()
    : (a: string, c: string) => a === c;
  if (!b.rest.every((seg, i) => eq(t.rest[i], seg))) return null;
  return t.rest.slice(b.rest.length);
}

/** Whether `target` stays lexically inside UNC share `base` without leaving its root. */
export function isSameShareTarget(base: string, target: string): boolean {
  return sameShareParts(base, target) !== null;
}

const DEFAULT_JOIN_API: Pick<typeof posix, "join" | "sep"> = { join, sep };

function splitUncPrefix(base: string, pathSep: string): { root: string; rest: string[] } | null {
  const unc = parseUncShare(base, pathSep);
  if (!unc) return null;
  const t = base.trim();
  const norm = isWinStyleUnc(t, pathSep) ? normalizeUncPrefix(t).replaceAll("\\", "/") : t;
  const [srv, sh] = norm.slice(2).split("/");
  return { root: `${pathSep}${pathSep}${srv}${pathSep}${sh}`, rest: unc.rest };
}

/** Join `parts` onto `base` without letting POSIX `path.join` collapse leading `//server/share`. */
export function joinPreservingRootWith(
  base: string,
  parts: string[],
  pathApi: Pick<typeof posix, "join" | "sep">,
): string {
  const unc = splitUncPrefix(base, pathApi.sep);
  if (!unc) return pathApi.join(base, ...parts);
  const tail = unc.rest.length > 0 ? pathApi.sep + unc.rest.join(pathApi.sep) : pathApi.sep;
  const sub = pathApi.join(tail, ...parts).slice(1);
  return sub ? `${unc.root}${pathApi.sep}${sub}` : unc.root;
}

/** Join `parts` onto `base`, preserving leading `//server/share` on POSIX as well as Windows. */
export function joinPreservingRoot(base: string, ...parts: string[]): string {
  return joinPreservingRootWith(base, parts, DEFAULT_JOIN_API);
}

/** Resolve `base` without collapsing leading `//server/share` on POSIX. */
export function resolvePreservingRoot(base: string): string {
  const unc = splitUncPrefix(base, sep);
  if (!unc) return resolve(normalizeUncPrefix(base));
  return unc.rest.length > 0 ? `${unc.root}${sep}${unc.rest.join(sep)}` : unc.root;
}

function relativePartsUnderShare(baseRest: string[], target: string, pathSep: string): string[] | null {
  const pathMod = pathSep === "\\" ? win32 : posix;
  if (pathMod.isAbsolute(target) || (pathSep === "\\" && /^[A-Za-z]:/.test(target))) return null;
  const segs = (pathSep === "\\" ? target.split(/[\\/]+/) : target.split("/")).filter((s) => s !== "" && s !== ".");
  const cur = [...baseRest];
  for (const seg of segs) {
    if (seg === "..") {
      if (cur.length === 0) return null;
      cur.pop();
    } else {
      cur.push(seg);
    }
  }
  if (cur.length < baseRest.length) return null;
  const eq = pathSep === "\\"
    ? (a: string, c: string) => a.toLowerCase() === c.toLowerCase()
    : (a: string, c: string) => a === c;
  if (!baseRest.every((seg, i) => eq(cur[i], seg))) return null;
  return cur.slice(baseRest.length);
}

/**
 * Lexical path segments from `base` to `target`, or null when `target` is a
 * disallowed network target, contains a null byte or escapes `base`. Checks UNC
 * shares lexically first so POSIX `resolve("//server/share")` cannot collapse `//`.
 */
export function containedRelativeParts(base: string, target: string, pathSep: string = sep): string[] | null {
  if (!base || !target || base.includes("\0") || target.includes("\0")) return null;
  if (isNetworkPath(target)) return sameShareParts(base, target, pathSep);
  if (isNetworkPath(base)) {
    const b = parseUncShare(base, pathSep);
    return b ? relativePartsUnderShare(b.rest, target, pathSep) : null;
  }
  const pathMod = pathSep === "\\" ? win32 : posix;
  const root = pathMod.resolve(normalizeUncPrefix(base));
  const rel = pathMod.relative(root, pathMod.resolve(root, normalizeUncPrefix(target)));
  if (rel === ".." || rel.startsWith(`..${pathSep}`) || pathMod.isAbsolute(rel)) return null;
  return rel === "" ? [] : rel.split(pathSep);
}
