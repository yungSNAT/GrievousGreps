/**
 * The file reads under "may be out of date" (design 4.18, R35): small files, and a checkout's git folder (its
 * remotes, loose refs and packed-refs, through a worktree's or submodule's `gitdir` and `commondir`). No process, no
 * network, nothing written. Split from anchors.ts (500-line rule).
 */
import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Anchor } from './anchors.js';
import { isNetworkPath, stripTrailingSlashes } from '../util/paths.js';
import { MAX_SMALL_READ, readCommonGitDir, readGitDirPointer, readSmall, resolveInside, resolveInsideReal, safeRealpath } from '../util/safe-fs.js';

export const MAX_READ = MAX_SMALL_READ;
export { readSmall };
export const isFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };
export const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

export interface Git { common: string; remotes: Map<string, string>; packed: string | null | undefined; reftable: boolean; sparse: boolean }

function safeInside(base: string, ...segs: string[]): string | null {
  try {
    const realBase = safeRealpath(base);
    return resolveInside(realBase, join(realBase, ...segs));
  } catch {
    return null;
  }
}

function safeInsideReal(base: string, ...segs: string[]): string | null {
  try {
    const realBase = safeRealpath(base);
    return resolveInsideReal(realBase, realBase, join(realBase, ...segs));
  } catch {
    return null;
  }
}

function parseRemotes(config: string): Map<string, string> {
  const remotes = new Map<string, string>();
  let current: string | null = null;
  for (const line of config.split('\n')) {
    const sec = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
    if (sec) { current = sec[1]!; continue; }
    if (/^\s*\[/.test(line)) { current = null; continue; }
    // The value runs from its first to its last non-space character, so a run of spaces is read once.
    const url = /^\s*url\s*=\s*(\S(?:.*\S)?)\s*$/.exec(line);
    if (current && url) remotes.set(current, url[1]!);
  }
  return remotes;
}

function findGitDir(checkout: string): string | null {
  let dir = resolve(checkout);
  for (let n = 0; n < 40; n++, dir = dirname(dir)) {
    const dot = join(dir, '.git');
    try {
      const st = lstatSync(dot);
      if (st.isDirectory()) return safeRealpath(dot);
      return st.isFile() ? readGitDirPointer(dot, dir) : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
    if (dirname(dir) === dir) break;
  }
  return null;
}

/** The common git folder (through a worktree's gitdir and commondir), its remotes and packed refs. Null outside git. */
export function gitOf(checkout: string): Git | null {
  if (!checkout || isNetworkPath(checkout)) return null;
  const gitDir = findGitDir(checkout);
  if (!gitDir) return null;
  const common = readCommonGitDir(gitDir);
  if (!common) return null;
  const remotes = parseRemotes(readSmall(join(common, 'config')) ?? '');
  const reftable = exists(join(common, 'reftable'));
  const sparseHere = safeInsideReal(gitDir, 'info', 'sparse-checkout');
  const sparseCommon = safeInsideReal(common, 'info', 'sparse-checkout');
  // A sparse checkout leaves files out on purpose (the file can stay after `sparse-checkout disable`: not sure either way).
  const sparse = Boolean((sparseHere && exists(sparseHere)) || (sparseCommon && exists(sparseCommon)));
  return { common, remotes, packed: undefined, reftable, sparse };
}

/** `host/owner/repo` for an https, ssh or scp-style URL; null otherwise (a remote's name). */
function urlKey(url: string): string | null {
  const u = stripTrailingSlashes(url.trim()).replace(/\.git$/, '');
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (m) return `${m[1]!.toLowerCase()}/${m[2]}`;
  const scp = /^(?:[^@/:]+@)?([^/:]+):([^/].*)$/.exec(u);
  return scp ? `${scp[1]!.toLowerCase()}/${scp[2]}` : null;
}

/** The remote's name: itself when the config has it, else the remote whose URL is the same repo; null when none. */
function remoteName(git: Git, remote: string): string | null {
  const rem = safeInsideReal(git.common, 'refs', 'remotes', remote);
  if (git.remotes.has(remote) || (rem && exists(rem))) return remote;
  const want = urlKey(remote);
  if (!want) return null;
  for (const [name, url] of git.remotes) if (urlKey(url) === want) return name;
  return null;
}

/** packed-refs past this is not read: one search of a 15 MB file took 12 ms, five skills 400 ms (review). Not sure, never gone. */
const MAX_PACKED = 4 * MAX_READ;
/**
 * The packed refs' text, `\n` first and last, searched with indexOf; '' when there is none, null when it is too big
 * or can't be read (not sure). Held in memory for the process while its size and mtime stay: a hook checks up to 5
 * skills against one file. Nothing is written (R35).
 */
let packedMemo: { path: string; size: number; mtimeMs: number; text: string | null } | null = null;
function readPacked(common: string): string | null {
  let path: string;
  try { path = join(safeRealpath(common), 'packed-refs'); } catch { return null; }
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(path); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null; }
  if (!st.isFile()) return null;
  if (packedMemo && packedMemo.path === path && packedMemo.size === st.size && packedMemo.mtimeMs === st.mtimeMs) return packedMemo.text;
  const raw = readSmall(path, MAX_PACKED);
  const text = raw === null ? null : `\n${raw}\n`.replace(/\r/g, '');
  packedMemo = { path, size: st.size, mtimeMs: st.mtimeMs, text };
  return text;
}
function packed(git: Git): string | null {
  if (git.packed === undefined) git.packed = readPacked(git.common);
  return git.packed;
}

/** Is the ref there: true, false, or null when packed-refs couldn't be read and it isn't loose. */
function hasRef(git: Git, ref: string): boolean | null {
  const path = safeInside(git.common, ...ref.split('/'));
  if (!path) return null;
  if (isFile(path)) return true;
  const text = packed(git);
  return text === null ? null : text.includes(` ${ref}\n`);
}

/** A ref's object id (loose, then packed), or null when it isn't there or can't be read (phase 2 c4: the CI check). */
export function refOid(git: Git, ref: string): string | null {
  if (git.reftable) return null;
  const path = safeInsideReal(git.common, ...ref.split('/'));
  const loose = path ? readSmall(path, 4096) : null;
  if (loose !== null) return /^[0-9a-f]{40,64}\s*$/.test(loose) ? loose.trim() : null;
  const text = packed(git);
  const m = text === null ? null : new RegExp(`\\n([0-9a-f]{40,64}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`).exec(text);
  return m ? m[1]! : null;
}

/** Does the checkout know any of this remote's branches (a loose ref under refs/remotes/<remote>, or a packed one)? */
function remoteKnown(git: Git, remote: string): boolean {
  const rem = safeInsideReal(git.common, 'refs', 'remotes', remote);
  if (rem) {
    try {
      if (readdirSync(rem).some((n) => n !== 'HEAD')) return true;
    } catch { /* none loose */ }
  }
  const text = packed(git);
  if (text === null) return false;
  const key = ` refs/remotes/${remote}/`;
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    if (!text.startsWith('HEAD\n', i + key.length)) return true;
  }
  return false;
}

/** Branch anchor gone? null when it can't be known (the remote isn't one this checkout has). */
export function branchGone(git: Git, a: Anchor): { gone: boolean; remote?: string } | null {
  // reftable keeps refs in neither loose files nor packed-refs: nothing here can say a branch is gone.
  if (git.reftable) return null;
  if (a.via === 'checkout') {
    const local = hasRef(git, `refs/heads/${a.name}`);
    if (local !== false) return local ? { gone: false } : null;
    const remotesDir = safeInsideReal(git.common, 'refs', 'remotes');
    let remotes: string[] = [...git.remotes.keys()];
    if (remotesDir) try { remotes = [...new Set([...remotes, ...readdirSync(remotesDir)])]; } catch { /* none */ }
    return remotes.some((r) => hasRef(git, `refs/remotes/${r}/${a.name}`) === true) ? { gone: false } : { gone: true };
  }
  const remote = a.remote ? remoteName(git, a.remote) : null;
  // A remote this checkout never fetched says nothing about its branches.
  if (!remote || !remoteKnown(git, remote)) return null;
  const has = hasRef(git, `refs/remotes/${remote}/${a.name}`);
  return has === null ? null : { gone: !has, remote };
}


/** At most this many branch names are read from one checkout. */
const MAX_BRANCHES = 2000;

/**
 * D136 (3): the branch names a checkout knows, local and remote (`refs/heads/<b>`, `refs/remotes/<r>/<b>`), loose and
 * packed, so "deploy it to dev" can be the ship job for any branch the repo has. Empty outside git, or under reftable.
 */
export function repoBranches(checkout: string): Set<string> {
  const out = new Set<string>();
  const git = gitOf(checkout);
  if (!git || git.reftable) return out;
  const add = (name: string) => { if (name && name !== 'HEAD' && out.size < MAX_BRANCHES) out.add(name); };
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 6 || out.size >= MAX_BRANCHES) return;
    let names: import('node:fs').Dirent[];
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`, depth + 1);
      else if (e.isFile()) add(`${prefix}${e.name}`);
    }
  };
  const heads = safeInsideReal(git.common, 'refs', 'heads');
  if (heads) walk(heads, '', 0);
  const remotes = safeInsideReal(git.common, 'refs', 'remotes');
  if (remotes) {
    try {
      for (const r of readdirSync(remotes, { withFileTypes: true })) if (r.isDirectory()) walk(join(remotes, r.name), '', 0);
    } catch { /* no remotes */ }
  }
  for (const m of (packed(git) ?? '').matchAll(/ refs\/(?:heads|remotes\/[^/\s]+)\/(\S+)\n/g)) add(m[1]!);
  return out;
}

const branchMemo = new Map<string, Set<string>>();
/** A lazy `hasBranch` for matchJob (D136 (3)): the checkout's branches are read at the first ask that needs them, once a process. */
export function branchTest(checkout: string): (name: string) => boolean {
  return (name) => {
    if (!checkout) return false;
    let b = branchMemo.get(checkout);
    if (!b) {
      if (branchMemo.size >= 20) branchMemo.clear();
      branchMemo.set(checkout, (b = repoBranches(checkout)));
    }
    return b.has(name);
  };
}
