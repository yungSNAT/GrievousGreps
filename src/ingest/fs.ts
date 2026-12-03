/**
 * Filesystem walking used by `init`/`check` to enumerate a repo's source files.
 */
import { findProgram, spawnSync } from "../util/program.js";
import { type Dirent, type Stats, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isNetworkPath } from "../util/paths.js";
import { readCommonGitDir, readGitDirPointer, readSmall, resolvePointerTarget, safeLstat, statOptional, walkSafeRealpath } from "../util/safe-fs.js";

/** Directories that are dependency/build output, never source. */
export const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  // The underscore spelling that Sphinx, CMake, Jekyll and the OCaml tools all
  // emit. Left out, a materialized build tree lands in the graph as ordinary
  // source: one repo here indexed 4,484 files of vendored WordPress against 121
  // hand-written ones, and queries slowed enough that the prompt hook's budget
  // could no longer fit them. `--include-dir _build` remains the way back in.
  "_build",
  "out",
  "target",
  "vendor",
  "coverage",
  "__pycache__",
  "venv",
]);

/** Dot folders that hold tools' caches, environments, vendored builds or this tool's own
 * state, never a repository's source. Other dot folders that Git lists are walked. */
const DOT_SKIP_DIRS = new Set([
  ".git", ".graft", ".trail", ".venv", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".yarn", ".pnpm-store", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".gradle",
  ".dart_tool", ".pub-cache", ".bundle", ".ipynb_checkpoints", ".terraform",
]);

/** Files above this size are generated/vendored in practice, not hand-written code. */
export const MAX_FILE_BYTES = 1_000_000;

/**
 * Directory names `--include-dir` can never un-skip. `.git` is the
 * repository's own metadata, not source — indexing it would drown the graph
 * in objects and refs. `.trail` (and the older `.graft`) is Trail's own cache
 * and state: indexing it would feed the graph its own output. Shared with the
 * CLI validator so a forbidden name is rejected up front instead of persisting
 * a no-op.
 */
export const NEVER_INCLUDE_DIRS = new Set([".git", ".trail", ".graft"]);

/**
 * Whether a directory named `name` should be skipped when walking a repo tree:
 * any dot-prefixed directory (`.git`, `.github`, `.vscode`, `.kb`, ...) or one of
 * {@link SKIP_DIRS} not named in `includes`. `walkFilesystem` below and the
 * git-child discovery in `graph/scopes.ts` use it as is; `skippedPath` uses it
 * for every name except a dot folder above the file, which it checks against
 * {@link DOT_SKIP_DIRS} and `includes` instead.
 *
 * `includes` is the explicit, per-repo `graft build --include-dir` override
 * (persisted via `util/state.ts`'s `readIncludeDirs`, threaded in by each
 * caller) — a name in it is removed from the effective skip set for THIS
 * repo's walks, including a named hidden directory such as `.kb`. Absent/empty
 * ≡ today's default behavior. Names in {@link NEVER_INCLUDE_DIRS} (`.git`,
 * `.trail`, `.graft`) stay skipped even when listed. It lifts only graft's own
 * skip list: in a Git repo, Git's ignore rules stay authoritative (see
 * {@link walkDir}).
 *
 * Outside Git an unlisted dot-directory is skipped wholesale; in a Git repo
 * `skippedPath` keeps the dot folders Git lists, other than unlisted
 * {@link DOT_SKIP_DIRS}.
 */
export function shouldSkipDir(name: string, includes?: ReadonlySet<string>): boolean {
  if (NEVER_INCLUDE_DIRS.has(name)) return true;
  if (includes?.has(name)) return false;
  if (name.startsWith(".")) return true;
  return SKIP_DIRS.has(name);
}

/**
 * Recursively list all files under a directory. Skips dot-directories (in a
 * Git repo only {@link DOT_SKIP_DIRS}) and dependency/build directories
 * (node_modules, dist, …) not named in `includes`, as {@link NEVER_INCLUDE_DIRS}
 * always are, and files over 1 MB.
 * In a Git worktree, tracked files plus untracked, non-ignored files come from
 * `git ls-files`; this gives indexing exactly Git's nested `.gitignore`,
 * negation, and global-exclude semantics. Non-Git directories retain the plain
 * filesystem walk. `includes` lifts only the built-in skip list — it never
 * overrides Git's ignore rules (un-ignore or `git add -f` a directory to
 * index it, the same contract as tracked-but-ignored files).
 *
 * Two INDEPENDENT opt-ins cross the repository boundary, because Git models two
 * different relationships and only one of them is a dependency the parent pins:
 *
 *   - `followSubmodules` follows a GITLINK — an index entry with mode `160000`,
 *     a commit the superproject versions.
 *   - `followNestedRepos` follows a nested clone the parent's index knows
 *     nothing about. Manifest-driven multi-repo tools (west, repo, gclient,
 *     tsrc, mr, …) all check dependencies out this way, and so does anyone who
 *     clones an upstream into the tree to patch it locally.
 *
 * Both default to false, preserving the historical superproject boundary. Each
 * child keeps its own ignore rules; uninitialized submodules and gitignored
 * nested clones remain absent either way (`--exclude-standard` never emits
 * them, so there is nothing to follow).
 */
export interface WalkOptions {
  /** Include initialized Git submodules (gitlinks) recursively. Default false. */
  followSubmodules?: boolean;
  /** Include nested Git clones the parent index does not track. Default false. */
  followNestedRepos?: boolean;
}

/**
 * Directory `walkDir` actually enumerates.
 *
 * `path.resolve` does not follow a symlink, and git discovers the repo from the
 * child cwd. Unwrap a symlink-to-directory once so the walk runs inside the
 * target. Ordinary directories stay as `resolve(dir)` — not `realpath` — so a
 * macOS `/var/folders/…` scratch path is the path the caller handed us.
 *
 * A broken symlink throws instead of the `scandir ENOENT` `readdirSync` would
 * raise after git fails. Internal symlink policy is not decided here.
 */
export function canonicalWalkRoot(dir: string): string {
  const { path: real, leafOnly } = walkSafeRealpath(dir, true);
  if (leafOnly && !lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) return resolve(dir);
  return real;
}

function escapedCanonical(canonical: string, abs: string): boolean {
  const rel = relative(canonical, abs);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Keep emitted paths on the requested root so relative paths stay stable. */
function remapWalkPaths(requested: string, canonical: string, files: string[]): string[] {
  if (requested === canonical) return files;
  const out: string[] = [];
  for (const abs of files) {
    if (escapedCanonical(canonical, abs)) continue;
    const rel = relative(canonical, abs);
    if (rel === "") continue;
    out.push(join(requested, rel));
  }
  return out;
}

/**
 * Recursively list source files under `dir`. A directory symlink as the *input
 * root* is unwrapped once ({@link canonicalWalkRoot}); emitted paths are remapped
 * onto the caller-facing root so `relPosix` stays `src/foo.ts` rather than a
 * `../` escape through the physical path (macOS `/tmp` → `/private/tmp`).
 * Symlinks *inside* the tree are not followed: git still `lstat`s each listed
 * path, and the filesystem walk still requires `Dirent.isFile` / `isDirectory`.
 */
export function walkDir(
  dir: string,
  includes?: ReadonlySet<string>,
  opts: WalkOptions = {},
): string[] {
  const root = canonicalWalkRoot(dir);
  const requested = resolve(dir);
  const files = gitVisibleFiles(root, includes, opts) ?? walkFilesystem(root, includes);
  return remapWalkPaths(requested, root, files);
}

const MAX_GIT_META_ENTRIES = 2048;
const GIT_META_SUBDIRS = ["info", "objects"];
// Deepest scanned metadata directory, e.g. objects/info/commit-graphs; anything deeper fails closed.
const MAX_GIT_META_DEPTH = 3;
const GIT_FILE_META_NAMES = new Set(["commondir", "config", "config.worktree", "head", "index"]);
const GIT_CONFIG_META_NAMES = new Set(["config", "config.worktree"]);

const UNSAFE_GIT_CONFIG_KEYS = new Set([
  "excludesfile",
  "attributesfile",
  "hookspath",
  "fsmonitor",
  "sshcommand",
  "askpass",
  "helper",
  "external",
  "worktreeconfig",
  "objectdirectory",
]);

const GIT_VALUE_ESCAPES: Record<string, string> = {
  "\\": "\\",
  "\"": "\"",
  n: "\n",
  t: "\t",
  b: "\b",
};

interface GitMetaContext {
  gitDir: string;
  worktreeRoot: string;
}

function skipConfigSection(line: string, start: number): { unsafe: boolean; next: number } {
  if (/^include(?:if)?(?=[\s"\]])/i.test(line.slice(start + 1))) return { unsafe: true, next: line.length };
  let inQuote = false;
  let esc = false;
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inQuote = false;
      continue;
    }
    if (ch === "\"") inQuote = true;
    else if (ch === "]") return { unsafe: false, next: i + 1 };
  }
  return { unsafe: true, next: line.length };
}

function parseGitConfigValue(rest: string): string | null {
  const eq = /^[ \t]*=/.exec(rest);
  if (!eq) return null;
  let start = eq[0].length;
  while (rest[start] === " " || rest[start] === "\t") start++;
  const src = rest.slice(start);
  if (/[\r\n\u2028\u2029]/.test(src)) return null;
  let out = "";
  let lastNonSpace = 0;
  let inQuote = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inQuote && (ch === "#" || ch === ";")) break;
    if (!inQuote && (ch === " " || ch === "\t")) { out += ch; continue; }
    if (ch === "\"") {
      inQuote = !inQuote;
    } else if (ch === "\\") {
      const mapped = GIT_VALUE_ESCAPES[src.charAt(++i)];
      if (mapped === undefined) return null;
      out += mapped;
    } else {
      out += ch;
    }
    lastNonSpace = out.length;
  }
  return inQuote ? null : out.slice(0, lastNonSpace);
}

function isSafeWorktreeValue(dir: string, val: string, worktreeRoot: string): boolean {
  const expected = resolvePointerTarget(worktreeRoot, ".", false, true);
  if (!expected || !val) return false;
  const resolved = resolvePointerTarget(dir, val, false, true);
  return Boolean(resolved && relative(expected, resolved) === "");
}

function isUnsafeConfigEntry(key: string, rest: string, dir: string, worktreeRoot: string): boolean {
  if (!key || UNSAFE_GIT_CONFIG_KEYS.has(key) || key.startsWith("alternate")) return true;
  const val = /^[ \t]*(?:[#;].*)?$/.test(rest) ? "" : parseGitConfigValue(rest);
  if (val === null) return true;
  return key === "worktree" && !isSafeWorktreeValue(dir, val, worktreeRoot);
}

function hasUnsafeGitConfig(raw: string, dir: string, worktreeRoot: string): boolean {
  for (const line of raw.split(/\r?\n/)) {
    let i = 0;
    while (i < line.length) {
      while (line[i] === " " || line[i] === "\t") i++;
      if (i >= line.length || line[i] === "#" || line[i] === ";") break;
      if (line[i] === "[") {
        const sec = skipConfigSection(line, i);
        if (sec.unsafe) return true;
        i = sec.next;
        continue;
      }
      const keyStart = i;
      while (i < line.length && /[A-Za-z0-9-]/.test(line[i])) i++;
      const key = line.slice(keyStart, i).toLowerCase();
      if (isUnsafeConfigEntry(key, line.slice(i), dir, worktreeRoot)) return true;
      break;
    }
  }
  return false;
}

// Node decodes a name that is not valid UTF-8 (or UTF-16 on Windows) to U+FFFD, so joining it names
// another path than the one Git opens; such a name fails closed, as canonicalPointer refuses one.
const isUndecodedName = (name: string): boolean => name.includes("\uFFFD");

function listBoundedMetaEntries(dirPath: string): string[] | null {
  try {
    const entries = readdirSync(dirPath);
    return entries.length > MAX_GIT_META_ENTRIES || entries.some(isUndecodedName) ? null : entries;
  } catch {
    return null;
  }
}

function isSafeTopMetaDir(dir: string, worktreeRoot: string): boolean {
  const entries = listBoundedMetaEntries(dir);
  if (!entries) return false;
  for (const name of entries) {
    const entry = join(dir, name);
    const st = statOptional(entry);
    if (!st || st.isSymbolicLink()) return false;
    const lower = name.toLowerCase();
    if ((GIT_FILE_META_NAMES.has(lower) || lower.startsWith("sharedindex.")) && !st.isFile()) return false;
    if (GIT_CONFIG_META_NAMES.has(lower)) {
      const raw = readSmall(entry);
      if (raw === null || hasUnsafeGitConfig(raw, dir, worktreeRoot)) return false;
    }
  }
  return true;
}

// An alternate store brings its own loose objects, packs and nested alternates, so an alternates
// file at any level is accepted only when it names no path: empty or line feeds only, because Git
// keeps every other byte, a lone space included, as a pathname.
function isSafeAlternatesEntry(name: string, entry: string, st: Stats): boolean {
  const lower = name.toLowerCase();
  if (lower === "http-alternates") return false;
  if (lower !== "alternates") return true;
  if (!st.isFile()) return false;
  const raw = readSmall(entry);
  return raw !== null && /^\n*$/.test(raw);
}

// Every leaf under info/ and objects/ (loose objects in objects/xx/ included) must be a real entry:
// Git can open any of them, for example when it expands a sparse index.
function isSafeMetaSubdir(dir: string, rel: string): boolean {
  const subDir = join(dir, rel);
  const dirSt = statOptional(subDir);
  if (dirSt === undefined) return true;
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
  const entries = listBoundedMetaEntries(subDir);
  if (!entries) return false;
  for (const name of entries) {
    const entry = join(subDir, name);
    const st = statOptional(entry);
    if (!st || st.isSymbolicLink()) return false;
    const childRel = `${rel}/${name}`;
    if (st.isDirectory() && (childRel.split("/").length > MAX_GIT_META_DEPTH || !isSafeMetaSubdir(dir, childRel))) return false;
    if (!isSafeAlternatesEntry(name, entry, st)) return false;
  }
  return true;
}

function isSafeGitMetaDir(gitDir: string, worktreeRoot: string): boolean {
  // Pointers are read canonically: one Git reads as another path fails closed.
  const safeGitDir = readCommonGitDir(gitDir, false, true);
  if (!safeGitDir) return false;
  for (const dir of new Set([gitDir, safeGitDir])) {
    if (!isSafeTopMetaDir(dir, worktreeRoot)) return false;
    for (const rel of GIT_META_SUBDIRS) {
      if (!isSafeMetaSubdir(dir, rel)) return false;
    }
  }
  return true;
}

function resolveSafeGitContext(root: string): GitMetaContext | null {
  if (!root || isNetworkPath(root)) return null;
  const start = resolve(root);
  if (isNetworkPath(start)) return null;
  let cur = start;
  while (true) {
    const dot = join(cur, ".git");
    const st = statOptional(dot);
    if (st === null) return null;
    if (st) {
      let gitDir: string | null = dot;
      if (!st.isDirectory()) gitDir = st.isFile() ? readGitDirPointer(dot, cur, false, true) : null;
      return gitDir && isSafeGitMetaDir(gitDir, cur) && hasSafeNestedGits(start) ? { gitDir, worktreeRoot: cur } : null;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Verify the nearest ancestor `.git` governing `root`, and every `.git` below `root`, is not a symlink or unsafe pointer. */
export function hasSafeGitMetadata(root: string): boolean {
  return resolveSafeGitContext(root) !== null;
}

/** Prove every directory segment above `rel`'s leaf under `root` is a non-symlink directory. */
export function hasRealAncestors(root: string, rel: string, dirOk: Map<string, boolean>, pathSep = sep): boolean {
  if (!rel || rel.includes("\0") || isNetworkPath(rel) || isAbsolute(rel)) return false;
  const segs = rel.split(pathSep === "\\" ? /[\\/]/ : "/").filter((s) => s !== "" && s !== ".");
  if (segs.length === 0 || segs.some((s) => s === ".." || /^[A-Za-z]:/.test(s))) return false;
  segs.pop();
  let cur = root;
  for (const seg of segs) {
    cur = join(cur, seg);
    let ok = dirOk.get(cur);
    if (ok === undefined) {
      const st = safeLstat(cur);
      ok = Boolean(st && !st.isSymbolicLink() && st.isDirectory());
      dirOk.set(cur, ok);
    }
    if (!ok) return false;
  }
  return true;
}

function hasSafeChildGit(abs: string): boolean {
  const dir = safeLstat(abs);
  if (!dir || !dir.isDirectory()) return false;
  const dot = join(abs, ".git");
  const st = safeLstat(dot);
  if (st?.isDirectory()) return isSafeGitMetaDir(dot, abs);
  if (!st?.isFile()) return false;
  const gitDir = readGitDirPointer(dot, abs, true, true);
  if (!gitDir) return false;
  return !safeLstat(gitDir) || isSafeGitMetaDir(gitDir, abs);
}

const MAX_NESTED_GIT_SCAN_DIRS = 100_000;

/** Whether every directory below `root` that has a `.git` passes the child check. Git's `--others`
 * scan opens the metadata such a `.git` names before any child check runs (dir.c treat_directory,
 * setup.c is_nonbare_repository_dir), so it must pass first. Git runs as this process, so a
 * directory it is denied (EACCES, EPERM) hides nothing; any other error, a name that did not
 * decode or more than `maxDirs` directories fails closed. */
export function hasSafeNestedGits(root: string, maxDirs = MAX_NESTED_GIT_SCAN_DIRS): boolean {
  const pending = [root];
  for (let scanned = 0; pending.length > 0; scanned++) {
    if (scanned === maxDirs) return false;
    const dir = pending.pop()!;
    let entries: Dirent[];
    try {
      const dot = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
      if (dir !== root && dot && !hasSafeChildGit(dir)) return false;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") continue;
      return false;
    }
    for (const e of entries) {
      if (isUndecodedName(e.name)) return false;
      if (e.isDirectory() && e.name !== ".git") pending.push(join(dir, e.name));
    }
  }
  return true;
}

// core.multiPackIndex=false: Git joins multi-pack-index pack names to the pack directory unchecked.
export const GIT_SAFE_FLAGS = [
  "-c", "core.multiPackIndex=false",
  "-c", "core.excludesFile=",
  "-c", "core.attributesFile=",
  "-c", "core.hooksPath=",
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "core.sshCommand=false",
  "-c", "credential.helper=",
  "-c", "protocol.allow=never",
];

const GIT_STRIP_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "GIT_EXEC_PATH",
];

export function safeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env, isWin = process.platform === "win32"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of GIT_STRIP_ENV) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = isWin ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function spawnGitLsFiles(root: string, git: string, gitCtx: GitMetaContext, extraFlags: string[]) {
  return spawnSync(
    git,
    [...GIT_SAFE_FLAGS, "ls-files", ...extraFlags, "--cached", "--others", "--exclude-standard", "-z", "--"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...safeGitEnv(), GIT_DIR: gitCtx.gitDir, GIT_WORK_TREE: gitCtx.worktreeRoot },
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    },
  );
}

/** Git's canonical working-tree file set, relative to `dir`. Tracked files are
 * deliberately included even when a later ignore rule matches them; `.gitignore`
 * only controls untracked files in Git, and graft follows the same contract. */
function gitVisibleFiles(
  dir: string,
  includes?: ReadonlySet<string>,
  opts: WalkOptions = {},
  traversal?: { topRoot: string; activeRoots: Set<string>; git: string | null },
): string[] | null {
  const root = resolve(dir);
  const gitCtx = resolveSafeGitContext(root);
  if (!gitCtx) return null;
  // Git is looked up once, with the top root as the working folder: a child alone would admit a
  // `git` on PATH elsewhere in the top tree.
  const state = traversal ?? { topRoot: root, activeRoots: new Set<string>(), git: findProgram("git", { cwd: root }) };
  if (state.git === null) return null;
  // The recursive path costs an extra `-t --stage` classification, so take it
  // only when at least one boundary-crossing opt-in is on. With both off the
  // walk is byte-for-byte the historical one.
  if (opts.followSubmodules !== true && opts.followNestedRepos !== true) {
    return gitVisibleFilesShallow(root, state.git, gitCtx, includes);
  }

  const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
  if (state.activeRoots.has(rootKey)) return [];
  state.activeRoots.add(rootKey);

  // Following uses `-t --stage` so one process can distinguish gitlinks from
  // tracked and untracked files. `-z` keeps either form safe for unusual paths.
  const result = spawnGitLsFiles(root, state.git, gitCtx, ["-t", "--stage"]);
  if (result.status !== 0 || result.error || typeof result.stdout !== "string") {
    state.activeRoots.delete(rootKey);
    return null;
  }

  // A path can have multiple stage records during a merge. Collapse those
  // records and remember if any of them identifies the path as a gitlink or as
  // a nested-clone boundary.
  const entries = new Map<string, { gitlink: boolean; nested: boolean }>();
  for (const record of result.stdout.split("\0")) {
    if (!record) continue;
    if (record.length < 2 || record[1] !== " ") continue;

    const tag = record[0];
    const body = record.slice(2);
    let rel: string;
    let gitlink = false;
    let nested = false;
    if (tag === "?") {
      rel = body;
      // Git refuses to descend into a repository it does not own, so `--others`
      // collapses a nested clone to ONE trailing-slash directory entry while
      // every other untracked directory is expanded file by file. That slash is
      // the boundary marker — free, since this is the enumeration we already ran.
      if (rel.endsWith("/")) {
        nested = true;
        rel = rel.slice(0, -1);
      }
    } else {
      const tab = body.indexOf("\t");
      if (tab === -1) continue;
      gitlink = body.startsWith("160000 ");
      rel = body.slice(tab + 1);
    }
    if (!rel) continue;
    const prior = entries.get(rel);
    entries.set(rel, {
      gitlink: gitlink || prior?.gitlink === true,
      nested: nested || prior?.nested === true,
    });
  }

  const dirOk = new Map<string, boolean>();
  const out = new Set<string>();
  for (const [rel, entry] of entries) {
    const abs = resolve(root, rel);
    // Filter against the original superproject path. Otherwise a submodule
    // mounted at vendor/ or build/ would bypass the parent's skip policy when
    // recursion resets its relative root.
    if (skippedPath(relative(state.topRoot, abs), includes)) continue;
    if (!hasRealAncestors(root, rel, dirOk)) continue;

    const followChild =
      (entry.gitlink && opts.followSubmodules === true) ||
      (entry.nested && opts.followNestedRepos === true);
    if (followChild) {
      // A deinitialized gitlink can resolve upward to the superproject when Git
      // runs inside it, and a nested-looking directory may have no repo at all.
      // Requiring the child's own .git prevents duplicate, mis-prefixed parent
      // files and recursive loops.
      if (!hasSafeChildGit(abs)) continue;
      let childFiles = gitVisibleFiles(abs, includes, opts, state);
      if (childFiles === null) {
        // Do not let one broken child recreate a "healthy but incomplete"
        // graph. Match the top-level fail-soft contract locally: fall back to
        // the filesystem for this child only, preserving the parent repo's Git
        // visibility and every built-in skip/size guard. Child Git ignore rules
        // are unavailable in this exceptional path, just as they are when the
        // top-level Git command fails and walkDir uses its filesystem fallback.
        // Let an unreadable filesystem fallback surface rather than claiming a
        // healthy graph that silently omitted the child again.
        childFiles = walkFilesystem(abs, includes);
      }
      for (const file of childFiles) out.add(file);
      continue;
    }

    try {
      const stat = lstatSync(abs);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    } catch {
      // A tracked file deleted from the working tree is still printed by
      // `--cached`; absence means it is not part of the current source set.
      continue;
    }
    out.add(abs);
  }

  state.activeRoots.delete(rootKey);
  return [...out].sort(); // NOSONAR: strings only, so the default code-unit order is deterministic
}

/** The historical, non-recursive Git path. Kept separate so the default does
 * exactly the same command, filtering, ordering, and duplicate handling as it
 * did before submodule support existed. */
function gitVisibleFilesShallow(root: string, git: string, gitCtx: GitMetaContext, includes?: ReadonlySet<string>): string[] | null {
  const result = spawnGitLsFiles(root, git, gitCtx, []);
  if (result.status !== 0 || result.error || typeof result.stdout !== "string") return null;

  const dirOk = new Map<string, boolean>();
  const out: string[] = [];
  for (const rel of result.stdout.split("\0")) {
    if (!rel || skippedPath(rel, includes) || !hasRealAncestors(root, rel, dirOk)) continue;
    const abs = resolve(root, rel);
    try {
      const stat = lstatSync(abs);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    } catch {
      // A tracked file deleted from the working tree is still printed by
      // `--cached`; absence means it is not part of the current source set.
      continue;
    }
    out.push(abs);
  }
  return out;
}

/** A path Git lists (git-relative, either separator) is skipped when a folder on it is a
 * skippable name or a {@link DOT_SKIP_DIRS} folder. Other dot folders are kept: Git lists
 * only tracked files and untracked ones its ignore rules let through, such as trpc's tracked
 * `examples/.test/`, so a tool folder a repository neither ignores nor names in
 * DOT_SKIP_DIRS is walked too. The final segment doubles as the
 * dot-FILE check (`.eslintrc.js` and friends are not source either). */
function skippedPath(path: string, includes?: ReadonlySet<string>): boolean {
  const segments = path.replace(/\\/g, "/").split("/");
  const last = segments.pop()!;
  return shouldSkipDir(last, includes)
    || segments.some((segment) => (segment.startsWith(".")
      ? DOT_SKIP_DIRS.has(segment) && (NEVER_INCLUDE_DIRS.has(segment) || !includes?.has(segment))
      : shouldSkipDir(segment, includes)));
}

function walkFilesystem(dir: string, includes?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipDir(entry.name, includes)) continue;
      // Append one at a time rather than spreading: the child array becomes the
      // argument list of push(), and V8 caps that at ~128k. A single unignored
      // subtree with more paths than that (a browser profile or dataset under a
      // non-git repo, where listGitFiles returns null and this walker runs)
      // throws "Maximum call stack size exceeded" at trivial directory depth.
      for (const file of walkFilesystem(full, includes)) out.push(file);
    } else if (entry.isFile()) {
      if (entry.name.startsWith(".")) continue; // dot-files are not source either
      try {
        if (statSync(full).size > MAX_FILE_BYTES) continue;
      } catch {
        continue;
      }
      out.push(full);
    }
  }
  return out;
}
