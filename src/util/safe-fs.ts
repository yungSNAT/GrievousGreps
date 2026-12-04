/**
 * Filesystem access confined to a trusted base directory.
 *
 * graft writes its output under `<repo>/graft/`, appends to `<repo>/.gitignore`
 * and `.ignore`, edits instruction files, and inlines source spans — and a
 * repository (or a pull request the GitHub App checks out) can commit any of those
 * paths, or a directory above them, as a symlink. Following one would let committed
 * content redirect a read, write or delete to anywhere the running user can reach.
 *
 * Every such path goes through {@link resolveInside}: it resolves the path against a
 * base WITHOUT following any symlink below that base, and refuses anything that
 * lands outside it. The base itself is trusted — the repo root, or the parent of
 * the context dir so the `graft/` component itself is checked too.
 *
 * shortcut: the checks run before the operation, not through `openat`/`O_NOFOLLOW`
 * on each component (Node exposes neither portably). That defeats links already in
 * the tree — the committed-content threat — but not a local process swapping a
 * component between check and use. Closing that needs a native fd-relative walk.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- this module is the path
   validator: every path it hands to fs is the one being checked, or one it built. */
import { type BigIntStats, type Stats, closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { containedRelativeParts, isNetworkPath, joinPreservingRoot, normalizeUncPrefix, resolvePreservingRoot, sameShareParts, splitUncPrefix, stripTrailingSlashes } from "./paths.js";

/** Non-following stat returning `undefined` on ENOENT, `Stats` if present, or `null` on I/O/permission errors. */
export function statOptional(path: string): Stats | undefined | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return null;
  }
}

/** Non-following stat returning `undefined` on missing entries, `ENOTDIR` or permission errors. */
export function safeLstat(path: string): Stats | undefined {
  return statOptional(path) ?? undefined;
}

export const MAX_SYMLINK_HOPS = 16;
export const MAX_SMALL_READ = 1024 * 1024;

type StepPathApi = Pick<typeof posix, "parse" | "resolve" | "sep">;

/** Whether `target` equals `base` or lies lexically under it. */
export function isPathInBase(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function splitSegments(tail: string, pathSep: string): string[] {
  return (pathSep === "/" ? tail.split("/") : tail.split(/[\\/]+/)).filter((s) => s !== "" && s !== ".");
}

function splitWinRoot(
  parsedRoot: string,
  baseDir: string | undefined,
  pathApi: StepPathApi,
): { root: string; parts: string[] } {
  if (/^[A-Za-z]:$/.test(parsedRoot)) {
    const resolved = pathApi.resolve(parsedRoot);
    if (resolved === parsedRoot) throw new Error(`refusing unanchored drive path: ${parsedRoot}`);
    const anchor = splitSteps(resolved, undefined, pathApi);
    return { root: anchor.root!, parts: anchor.parts };
  }
  const bareRoot = parsedRoot === "\\" || (pathApi.sep === "\\" && parsedRoot === "/");
  const rawRoot = bareRoot ? pathApi.parse(baseDir ?? process.cwd()).root : parsedRoot;
  const root = /^\\\\\?\\[A-Za-z]:$/.test(rawRoot) ? `${rawRoot}\\` : rawRoot;
  return { root, parts: [] };
}

const DEFAULT_STEP_PATH_API: StepPathApi = { parse, resolve, sep };

/** Split `p` into an initial root (resolving drive-relative and bare roots) and normal path segments. */
export function splitSteps(
  p: string,
  baseDir?: string,
  pathApi: StepPathApi = DEFAULT_STEP_PATH_API,
): { root: string | null; parts: string[] } {
  const parsedRoot = pathApi.parse(p).root;
  if (!parsedRoot) {
    if (baseDir !== undefined) return { root: null, parts: splitSegments(p, pathApi.sep) };
    const cwd = process.cwd();
    if (isNetworkPath(cwd)) throw new Error(`refusing network path: ${cwd}`);
    const base = splitSteps(cwd, undefined, pathApi);
    return { root: base.root, parts: [...base.parts, ...splitSegments(p, pathApi.sep)] };
  }
  const tail = p.slice(parsedRoot.length);
  const { root, parts } = splitWinRoot(parsedRoot, baseDir, pathApi);
  return { root, parts: [...parts, ...splitSegments(tail, pathApi.sep)] };
}

function initWalk(
  targetPath: string,
  allowSameShare: boolean,
): { abs: string; cur: string; queue: string[]; shareRoot: string | null } {
  if (!isNetworkPath(targetPath)) {
    const abs = resolve(targetPath);
    if (isNetworkPath(abs)) throw new Error(`refusing network path: ${targetPath}`);
    const { root, parts } = splitSteps(targetPath);
    return { abs, cur: root!, queue: parts, shareRoot: null };
  }
  if (!allowSameShare) throw new Error(`refusing network path: ${targetPath}`);
  const parsed = splitUncPrefix(targetPath, sep);
  if (!parsed) throw new Error(`refusing network path: ${targetPath}`);
  const abs = parsed.rest.length > 0 ? `${parsed.root}${sep}${parsed.rest.join(sep)}` : parsed.root;
  return { abs, cur: parsed.root, queue: [...parsed.rest], shareRoot: parsed.root };
}

function stepUp(cur: string, shareRoot: string | null, abs: string): string {
  if (!shareRoot) return dirname(cur);
  if (cur === shareRoot) throw new Error(`refusing network symbolic link: ${abs}`);
  return cur.slice(0, cur.lastIndexOf(sep));
}

function stepSymlink(
  next: string,
  abs: string,
  cur: string,
  queue: string[],
  hops: number,
  shareRoot: string | null,
  refuseUndecoded: boolean,
): { cur: string; queue: string[]; hops: number } {
  if (hops + 1 > MAX_SYMLINK_HOPS) {
    throw Object.assign(new Error(`symbolic link loop: ${abs}`), { code: "ELOOP" });
  }
  const rawTarget = undecodedGuard(readlinkSync(next), refuseUndecoded, abs);
  if (isNetworkPath(rawTarget)) {
    const sameParts = shareRoot ? sameShareParts(shareRoot, rawTarget) : null;
    if (!sameParts) throw new Error(`refusing network symbolic link: ${abs}`);
    return { cur: shareRoot!, queue: [...sameParts, ...queue], hops: hops + 1 };
  }
  const target = splitSteps(normalizeUncPrefix(rawTarget), cur);
  if (shareRoot && target.root) throw new Error(`refusing network symbolic link: ${abs}`);
  return { cur: target.root ?? cur, queue: [...target.parts, ...queue], hops: hops + 1 };
}

export function verifyShareRealpath(
  real: string,
  shareRoot: string,
  abs: string,
  canonShareFn: (p: string) => string = realpathSync,
  pathSep = sep,
): string {
  if (isNetworkPath(real)) {
    if (!sameShareParts(shareRoot, real)) throw new Error(`refusing network symbolic link: ${abs}`);
    return real;
  }
  if (pathSep === "/") {
    const canonShare = stripTrailingSlashes(canonShareFn(shareRoot));
    if (canonShare && (real === canonShare || real.startsWith(`${canonShare}/`))) {
      return `${stripTrailingSlashes(shareRoot)}${real.slice(canonShare.length)}`;
    }
  }
  throw new Error(`refusing network symbolic link: ${abs}`);
}

function finishRealpath(
  cur: string,
  abs: string,
  onlyIfLeafSymlink: boolean,
  sawSymlink: boolean,
  shareRoot: string | null,
): string {
  if (onlyIfLeafSymlink && !sawSymlink) return abs;
  const real = realpathSync(cur);
  if (shareRoot) return verifyShareRealpath(real, shareRoot, abs);
  if (isNetworkPath(real)) throw new Error(`refusing network symbolic link: ${abs}`);
  return real;
}

/**
 * Walk symlinks component-by-component up to {@link MAX_SYMLINK_HOPS}, returning
 * the verified realpath alongside whether only a leaf symlink was traversed.
 */
export function walkSafeRealpath(
  targetPath: string,
  onlyIfLeafSymlink = false,
  allowSameShare = false,
  refuseUndecoded = false,
): { path: string; leafOnly: boolean } {
  const state = initWalk(undecodedGuard(targetPath, refuseUndecoded, targetPath), allowSameShare);
  let { cur, queue } = state;
  let hops = 0;
  let leafOnly = false;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "..") { cur = stepUp(cur, state.shareRoot, state.abs); continue; }
    const next = cur.endsWith(sep) ? `${cur}${seg}` : `${cur}${sep}${seg}`;
    const st = lstatSync(next, { throwIfNoEntry: false });
    if (!st) {
      if (onlyIfLeafSymlink && hops === 0 && queue.length === 0) return { path: state.abs, leafOnly: false };
      throw Object.assign(new Error(`broken symbolic link: ${state.abs}`), { code: "ENOENT" });
    }
    if (!st.isSymbolicLink()) { cur = next; continue; }
    leafOnly = (hops === 0 || leafOnly) && queue.length === 0;
    const stepped = stepSymlink(next, state.abs, cur, queue, hops, state.shareRoot, refuseUndecoded);
    cur = stepped.cur;
    queue = stepped.queue;
    hops = stepped.hops;
  }
  const path = finishRealpath(cur, state.abs, onlyIfLeafSymlink, hops > 0, state.shareRoot);
  return { path: undecodedGuard(path, refuseUndecoded, state.abs), leafOnly };
}

// Node decodes bytes that are not valid UTF-8 (or UTF-16 on Windows) to U+FFFD, so a path, link
// target or realpath holding it may name another path than the one Git opens; `refuse` throws on it.
function undecodedGuard(path: string, refuse: boolean, abs: string): string {
  if (refuse && path.includes("\uFFFD")) throw new Error(`refusing undecodable path: ${abs}`);
  return path;
}

/**
 * Resolve symlinks component-by-component up to {@link MAX_SYMLINK_HOPS}, checking
 * every intermediate directory and link target with `lstatSync` + {@link isNetworkPath}
 * before ever calling `realpathSync`.
 */
export function safeRealpath(targetPath: string, onlyIfLeafSymlink = false): string {
  return walkSafeRealpath(targetPath, onlyIfLeafSymlink).path;
}

/** Variant of {@link safeRealpath} that permits UNC paths and symlinks remaining on the same share. */
export function safeRealpathAllowSameShare(targetPath: string): string {
  return walkSafeRealpath(targetPath, false, true).path;
}

/**
 * Verify `target` stays inside `absRoot` with real directories above the leaf
 * (and, unless `allowLeafSymlink`, at the leaf too), returning its verified realpath or null.
 */
export function resolveInsideReal(absRoot: string, realRoot: string, target: string, allowLeafSymlink = false): string | null {
  const parts = containedRelativeParts(absRoot, target);
  if (!parts) return null;
  let cur = absRoot;
  for (const [i, part] of parts.entries()) {
    cur = joinPreservingRoot(cur, part);
    const st = safeLstat(cur);
    if (!st) return null;
    if (i < parts.length - 1) {
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } else if (st.isSymbolicLink()) {
      if (!allowLeafSymlink) return null;
      try {
        const real = safeRealpath(cur);
        return isPathInBase(realRoot, real) ? real : null;
      } catch {
        return null;
      }
    }
  }
  try {
    const real = realpathSync(cur);
    return isPathInBase(realRoot, real) ? real : null;
  } catch {
    return null;
  }
}

/** Return `O_RDONLY` combined with `O_NOFOLLOW` when supported by the host `fs.constants`. */
export function readOpenFlags(fsConstants: Record<string, number | undefined> = constants): number {
  return constants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
}

/** Read a regular non-symlink UTF-8 file up to `max` bytes, using `O_NOFOLLOW` where supported. */
export function readSmall(path: string, max = MAX_SMALL_READ): string | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > max) return null;
    const fd = openSync(path, readOpenFlags());
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** `strict` refuses a path, link target or realpath that may not have decoded losslessly. */
export function resolvePointerTarget(baseDir: string, target: string, allowMissing = false, strict = false): string | null {
  if (!target || isNetworkPath(target)) return null;
  try {
    const raw = isAbsolute(target) ? (sep === "\\" && !/^(?:[A-Za-z]:|[\\/]{2}\?[\\/][A-Za-z]:)/.test(target) ? parse(resolve(baseDir)).root + target.slice(1) : target) : `${baseDir}${sep}${target}`;
    const real = walkSafeRealpath(raw, allowMissing, false, strict).path;
    const st = lstatSync(real, { throwIfNoEntry: false });
    return st ? (st.isDirectory() ? real : null) : (allowMissing ? real : null);
  } catch {
    return null;
  }
}

/** Whether `dir` holds a non-symlink `.git` directory or file. */
export function hasGitEntry(dir: string): boolean {
  if (!dir || isNetworkPath(dir)) return false;
  const st = safeLstat(join(dir, ".git"));
  return Boolean(st && (st.isDirectory() || st.isFile()));
}

/** Whether `target` exists inside `base` through real directories and leaf without following symlinks or probing network paths. */
export function existsInside(base: string, target: string): boolean {
  if (!base) return false;
  try {
    const safeBase = safeRealpath(base, true);
    const abs = resolveInside(safeBase, target);
    return Boolean(lstatSync(abs, { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

// Git keeps every byte of a pointer file except trailing CRs and LFs (setup.c get_common_dir_noenv
// and read_gitfile_raw), so a canonical value is one Git reads as the same path: one optional
// trailing LF, no other CR, LF or NUL, no surrounding whitespace and no byte that failed to decode.
// On Windows Git reads a rooted value without a drive (`\common`) on its working folder's drive and
// a drive without a root (`C:common`) against that drive's current folder, neither of which
// resolvePointerTarget knows, so both are refused.
export function canonicalPointer(raw: string, pathSep = sep): string | null {
  const value = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (value !== value.trim() || /[\r\n\0\uFFFD]/.test(value)) return null;
  return pathSep === "\\" && /^(?:[\\/](?![\\/])|[A-Za-z]:(?![\\/]))/.test(value) ? null : value;
}

// read_gitfile_raw requires "gitdir: " at the first byte.
function canonicalGitDirTarget(raw: string): string | null {
  return raw.startsWith("gitdir: ") ? canonicalPointer(raw.slice("gitdir: ".length)) : null;
}

/** Parse a `.git` file's `gitdir:` target in linear time, refusing symlinks and network targets.
 * `canonical` also refuses any value Git would read as a different path. */
export function readGitDirPointer(dotGitPath: string, baseDir: string, allowMissing = false, canonical = false): string | null {
  const raw = readSmall(dotGitPath, 4096);
  if (raw === null) return null;
  const target = canonical
    ? canonicalGitDirTarget(raw)
    : raw.split(/\r?\n/).find((l) => l.startsWith("gitdir:"))?.slice("gitdir:".length).trim();
  return target ? resolvePointerTarget(baseDir, target, allowMissing, canonical) : null;
}

/** Resolve `<gitDir>/commondir`, falling back to `gitDir` when absent and returning null on symlinks, errors or network targets.
 * `canonical` also refuses any value Git would read as a different path. */
export function readCommonGitDir(gitDir: string, requireFile = false, canonical = false): string | null {
  const safeGitDir = resolvePointerTarget(gitDir, ".", false, canonical);
  if (!safeGitDir) return null;
  const path = join(safeGitDir, "commondir");
  const st = statOptional(path);
  if (st === null) return null;
  if (!st) return requireFile ? null : safeGitDir;
  const raw = readSmall(path, 4096);
  if (raw === null) return null;
  const rel = canonical ? canonicalPointer(raw) : raw.trim();
  if (rel === null) return null;
  if (!rel) return requireFile ? null : safeGitDir;
  return resolvePointerTarget(safeGitDir, rel, false, canonical);
}

function resolveParentTarget(base: string, target: string): { abs: string; parent: string } {
  const parts = containedRelativeParts(base, target);
  if (!parts || parts.length === 0) {
    const reason = isNetworkPath(target) ? "a network path" : `a path outside ${resolvePreservingRoot(base)}`;
    throw new Error(`refusing ${reason}: ${target}`);
  }
  const root = resolvePreservingRoot(base);
  const parentParts = parts.slice(0, -1);
  const parentTarget = parentParts.length === 0 ? root : joinPreservingRoot(root, ...parentParts);
  const parent = resolveInside(base, parentTarget, true);
  return { parent, abs: joinPreservingRoot(parent, parts[parts.length - 1]) };
}

/**
 * Resolve `target` (absolute, or relative to `base`) and prove it stays inside
 * `base` through real directories: no `..` or absolute escape, and no existing
 * component below `base` — the leaf included — is a symlink (or, above the leaf,
 * or at the leaf when `requireLeafDir` is true, anything but a directory).
 * Components that do not exist yet are fine: there is nothing to follow. Throws
 * on a violation; returns the absolute path.
 *
 * shortcut: these checks run before the mkdir, open or rename they guard, so they stop a
 * link planted in a repository but not a swap made between the check and the write. The
 * ceiling is a process already running on the machine, which needs no such route. The
 * upgrade, if that ever changes, is fd-relative I/O (open each directory, then its child).
 */
export function resolveInside(base: string, target: string, requireLeafDir = false): string {
  const root = resolvePreservingRoot(base);
  const parts = containedRelativeParts(base, target);
  if (!parts) {
    const reason = isNetworkPath(target) ? "a network path" : `a path outside ${root}`;
    throw new Error(`refusing ${reason}: ${target}`);
  }
  const abs = parts.length === 0 ? root : joinPreservingRoot(root, ...parts);
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = joinPreservingRoot(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") break; // nothing below exists either
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to follow a symlink: ${cur}`);
    if ((i < parts.length - 1 || requireLeafDir) && !st.isDirectory()) {
      throw new Error(`refusing a non-directory: ${cur}`);
    }
  }
  return abs;
}

/**
 * The trusted base for a directory graft keeps under a repo `root`: `root` itself
 * when `dir` sits inside it, so every repository-controlled component between them
 * is checked (the default `graft/`, or a relative `--dir`/`GRAFT_DIR`), else `dir`'s
 * own parent, which the operator chose.
 *
 * A `dir` spelled through another name for the repository (different case on a
 * case-insensitive volume, a linked ancestor such as macOS `/tmp`, or a link to
 * the root or a directory under it) is still inside. The base is then the shortest
 * prefix of `dir`, in its own spelling, that resolves into the repository: that
 * prefix is an entry outside the repository, which the operator controls, and
 * every component below it is a repository entry the checks walk.
 */
export function trustedBaseFor(root: string, dir: string): string {
  const inside = resolve(dir) !== resolve(root) && isPathInBase(resolve(root), resolve(dir));
  if (inside) return root;
  const id = statSync(root, { bigint: true, throwIfNoEntry: false });
  if (id && id.ino !== 0n) {
    // Every prefix down from the filesystem root, which can itself be an alias (a
    // subst drive, a mount point).
    const prefixes: string[] = [];
    for (let cur = dirname(resolve(dir)); ; cur = dirname(cur)) {
      prefixes.unshift(cur);
      if (dirname(cur) === cur) break;
    }
    for (const prefix of prefixes) {
      let real: string;
      try {
        real = realpathSync.native(prefix);
      } catch {
        break; // nothing below a missing prefix exists to follow
      }
      if (isSameOrUnder(real, id)) return prefix;
    }
  }
  return dirname(dir);
}

/** Whether the real path `real`, or one of its ancestors, is the directory `id`
 * names; compared by device and inode, so case and aliases do not matter. */
function isSameOrUnder(real: string, id: BigIntStats): boolean {
  for (let cur = real, up = dirname(cur); ; cur = up, up = dirname(cur)) {
    const st = statSync(cur, { bigint: true, throwIfNoEntry: false });
    if (st && st.dev === id.dev && st.ino === id.ino) return true;
    if (cur === up) return false;
  }
}

/** {@link resolveInside} for a directory, creating whatever part of it is missing.
 * Every existing component was just proved a real directory, so the recursive
 * mkdir only ever creates real directories inside `base`. */
export function ensureDirInside(base: string, dir: string): string {
  const abs = resolveInside(base, dir, true);
  mkdirSync(abs, { recursive: true });
  return abs;
}

/**
 * Write `data` to `path`, which must sit inside `base` through real directories.
 * A symlink at the leaf is replaced, never written through: `atomic` renames a
 * fresh exclusive temp file over it, otherwise the link is unlinked first. The temp
 * name is unpredictable, so a committed `<name>.<pid>.tmp` link cannot catch it.
 */
export function writeFileInside(base: string, path: string, data: string | Uint8Array, opts: { atomic?: boolean } = {}): string {
  const { abs, parent } = resolveParentTarget(base, path);
  mkdirSync(parent, { recursive: true });
  if (opts.atomic) {
    replaceAtomically(abs, (tmp) => {
      writeFileSync(tmp, data, { flag: "wx" });
    });
    return abs;
  }
  if (isSymlink(abs)) rmSync(abs);
  writeFileSync(abs, data);
  return abs;
}

/** An atomic {@link writeFileInside} for content too large to hold as one string:
 * `fill` writes it in pieces to the open exclusive temp file. */
// eslint-disable-next-line no-unused-vars -- a parameter name inside a function type
export function streamFileInside(base: string, path: string, fill: (fd: number) => void): string {
  const { abs, parent } = resolveParentTarget(base, path);
  mkdirSync(parent, { recursive: true });
  replaceAtomically(abs, (tmp) => {
    const fd = openSync(tmp, "wx");
    try {
      fill(fd);
    } finally {
      closeSync(fd);
    }
  });
  return abs;
}

/** Copy `src` — which the caller has already validated — to `dest` inside `base`,
 * streamed into an exclusive temp file and renamed over the leaf like an atomic
 * {@link writeFileInside}, without holding the whole file in memory. */
export function copyFileInside(base: string, src: string, dest: string): string {
  const { abs, parent } = resolveParentTarget(base, dest);
  mkdirSync(parent, { recursive: true });
  replaceAtomically(abs, (tmp) => {
    copyFileSync(src, tmp, constants.COPYFILE_EXCL);
  });
  return abs;
}

/** Fill a fresh, unpredictably named sibling of `abs`, then rename it over `abs`:
 * the rename replaces a symlink leaf rather than following it. */
// eslint-disable-next-line no-unused-vars -- a parameter name inside a function type
function replaceAtomically(abs: string, fill: (tmp: string) => void): void {
  const tmp = `${abs}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fill(tmp);
    renameSync(tmp, abs);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing more we can do */ }
    throw e;
  }
}

/** The text of the regular file at `path` inside `base`, or null when there is none
 * there — a symlink leaf counts as none and is never read through. Throws, like
 * {@link resolveInside}, when the path escapes `base` or crosses a symlink above. */
export function readFileInside(base: string, path: string): string | null {
  const { abs } = resolveParentTarget(base, path);
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return st.isFile() ? readFileSync(abs, "utf8") : null;
}

/** Delete the file at `path` inside `base`. A symlink leaf is removed itself
 * (`rm` never follows one); a symlinked directory above it is refused. */
export function removeFileInside(base: string, path: string): void {
  const { abs } = resolveParentTarget(base, path);
  rmSync(abs, { force: true });
}

/**
 * The first link on the way from `root` to `path` that leaves `root`, or dangles,
 * or null. Laxer than {@link resolveInside}: wiring may keep `AGENTS.md -> CLAUDE.md`
 * inside the repo, because a write through that link stays in the repo.
 */
export function linkLeavingRoot(root: string, path: string): string | null {
  let realRoot: string;
  try {
    realRoot = safeRealpath(root);
  } catch {
    return null; // no root, so nothing under it to follow
  }
  const parts = containedRelativeParts(root, path);
  if (!parts) return null;
  let at = resolve(normalizeUncPrefix(root));
  for (const part of parts) {
    at = join(at, part);
    const st = safeLstat(at);
    if (!st) return null; // nothing there yet (or ENOTDIR/EACCES), so nothing below it to follow
    if (!st.isSymbolicLink()) continue;
    try {
      const real = safeRealpath(at);
      if (!isPathInBase(realRoot, real)) return at;
    } catch {
      return at;
    }
  }
  return null;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
