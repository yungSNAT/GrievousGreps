/**
 * util/program.ts: a program named bare is found in PATH's absolute folders only, and every module
 * starts its child processes through it (test/planted-program.test.ts plants programs for real).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { openBrowser } from "../src/util/browser.js";
import { admitted, execFileSync, findProgram, spawn, spawnSync } from "../src/util/program.js";
import { viaShare } from "./helpers.js";

const has = (...files: string[]) => (p: string) => files.includes(p);
/** Folders as given, with no links: these cases name folders that need not exist. */
const asGiven = { realpath: (dir: string) => dir, folders: () => [] };
const onWindows = (path: string, isFile: (p: string) => boolean, extra: NodeJS.ProcessEnv = {}, cmd = false) =>
  findProgram("git", { platform: "win32", env: { PATH: path, ...extra }, isFile, ...asGiven, cmd });

test("findProgram (Windows): PATH order, then PATHEXT's order, .com and .exe only", () => {
  assert.equal(onWindows("C:\\a;C:\\b", has("C:\\a\\git.exe", "C:\\b\\git.exe")), "C:\\a\\git.exe");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.com", "C:\\a\\git.exe")), "C:\\a\\git.com");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.com", "C:\\a\\git.exe"), { PATHEXT: ".EXE;.COM" }), "C:\\a\\git.exe", "the person's PATHEXT order");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.exe"), { PATHEXT: ".COM;.BAT" }), null, "an ending PATHEXT leaves out is not tried");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.exe"), { Pathext: ".BAT" }), null, "PATHEXT by any spelling");
  assert.equal(findProgram("git", { platform: "win32", env: { Path: "C:\\a" }, isFile: has("C:\\a\\git.exe"), ...asGiven }), "C:\\a\\git.exe", "a copied environment's Path");
  const both = { Path: "C:\\a", PATH: "C:\\b" }; // { ...process.env, PATH } on Windows: Node keeps PATH
  assert.equal(findProgram("git", { platform: "win32", env: both, isFile: has("C:\\a\\git.exe", "C:\\b\\git.exe"), ...asGiven }), "C:\\b\\git.exe");
});

test("findProgram (Windows): a git.cmd first on PATH is passed over for a later git.exe, and alone is not found", () => {
  assert.equal(onWindows("C:\\a;C:\\b", has("C:\\a\\git.cmd", "C:\\b\\git.exe")), "C:\\b\\git.exe");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.cmd", "C:\\a\\git.bat")), null);
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.cmd"), {}, true), "C:\\a\\git.cmd", "unless the caller runs .cmd through a shell");
  assert.equal(onWindows("C:\\a", has("C:\\a\\git.bat"), {}, true), null, "never a .bat");
  const named = (name: string) => findProgram(name, { platform: "win32", env: { PATH: "C:\\a" }, isFile: has("C:\\a\\cmd.exe"), ...asGiven });
  assert.equal(named("cmd.exe"), "C:\\a\\cmd.exe", "a name that already has its ending");
  assert.equal(named("cmd"), "C:\\a\\cmd.exe");
});

test("findProgram: empty and relative PATH entries are never looked in", () => {
  const seen: string[] = [];
  const any = (p: string) => { seen.push(p); return true; };
  assert.equal(onWindows('.;;tools;bin\\x;C:relative;"."', any), null);
  assert.equal(findProgram("git", { platform: "linux", env: { PATH: ".::bin:./x" }, isFile: any, ...asGiven }), null);
  assert.deepEqual(seen, []);
  assert.equal(onWindows('"C:\\Program Files\\Git\\cmd"', has("C:\\Program Files\\Git\\cmd\\git.exe")), "C:\\Program Files\\Git\\cmd\\git.exe", "a quoted entry");
});

test("findProgram (POSIX): PATH order; with no PATH, /usr/bin then /bin, as libuv", () => {
  assert.equal(findProgram("git", { platform: "linux", env: { PATH: "/opt/x:/usr/bin" }, isFile: has("/opt/x/git", "/usr/bin/git"), ...asGiven }), "/opt/x/git");
  assert.equal(findProgram("git", { platform: "linux", env: {}, isFile: has("/bin/git"), ...asGiven }), "/bin/git");
  assert.equal(findProgram("git", { platform: "linux", env: { PATH: "" }, isFile: has("/bin/git"), ...asGiven }), null, "an empty PATH is no PATH entry at all");
});

test("findProgram (POSIX): a file that is not executable is passed over", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "program-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "tool-a"), "#!/bin/sh\n", { mode: 0o644 });
  writeFileSync(join(dir, "tool-b"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(findProgram("tool-a", { env: { PATH: dir } }), null);
  assert.equal(findProgram("tool-b", { env: { PATH: dir } }), join(dir, "tool-b"));
});

const win = process.platform === "win32";
/** A runnable `trail-tool` in `dir` (an empty .exe is enough for the lookup on Windows); its path. */
function tool(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, win ? "trail-tool.exe" : "trail-tool");
  writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  return file;
}
/** A temporary folder by its real path (the runner's temp folder can be a symlink or a short name). */
function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "program-tree-")));
  // Windows can hold a just-spawned .exe open for a moment after the child exits (EPERM).
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}
/** `fn` with this process in `dir`. */
function inside<T>(dir: string, fn: () => T): T {
  const was = process.cwd();
  process.chdir(dir);
  try { return fn(); } finally { process.chdir(was); }
}
const find = (path: string, cwd?: string) => findProgram("trail-tool", { env: { PATH: path }, cwd });

test("findProgram: a PATH folder at or under the working folder is passed over, by real path", (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  const bin = tool(join(repo, "tools"));
  mkdirSync(join(repo, "sub"));
  assert.equal(find(join(repo, "tools"), repo), null, "under the child's working folder");
  assert.equal(find(join(repo, "tools"), join(repo, "tools")), null, "the child's working folder itself");
  assert.equal(inside(repo, () => find(join(repo, "tools"))), null, "under this process's working folder");
  assert.equal(find(join(repo, "tools"), join(repo, "sub")), bin, "elsewhere in the checkout: the person's own entry, used");
  symlinkSync(join(repo, "tools"), join(top, "link"), "junction");
  assert.equal(find(join(top, "link"), repo), null, "a link whose real folder is under the working folder");
  symlinkSync(repo, join(top, "repo-link"), "junction");
  assert.equal(find(join(repo, "tools"), join(top, "repo-link")), null, "a working folder given through a link");
});

test("findProgram: a folder the checkout links outside is still the checkout's: the entry as listed counts too", (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  mkdirSync(repo);
  const other = join(top, "elsewhere");
  mkdirSync(other);
  tool(join(top, "outside-bin"));
  symlinkSync(join(top, "outside-bin"), join(repo, "tools"), "junction");
  assert.equal(find(join(repo, "tools"), repo), null, "a folder in the checkout that links outside it");
  mkdirSync(join(repo, "node_modules"));
  symlinkSync(join(top, "outside-bin"), join(repo, "node_modules", ".bin"), "junction");
  assert.equal(find(join(repo, "node_modules", ".bin"), other), null, "node_modules/.bin as a link to an outside folder");
  const pkg = join(top, "pkg");
  mkdirSync(pkg);
  tool(join(top, "outside-modules", ".bin"));
  symlinkSync(join(top, "outside-modules"), join(pkg, "node_modules"), "junction");
  assert.equal(find(join(pkg, "node_modules", ".bin"), other), null, "node_modules itself as a link");
  symlinkSync(repo, join(top, "repo-link"), "junction");
  assert.equal(find(join(top, "repo-link", "tools"), join(top, "repo-link")), null, "both reached through a link to the checkout");
  assert.equal(find(join(repo, "tools", "..", "tools"), repo), null, "an entry with .. in it");
});

test("findProgram: Yarn's own bin folder (BERRY_BIN_FOLDER) is passed over", (t) => {
  const top = scratch(t);
  const berry = join(top, "xfs-1234", "bin");
  tool(berry);
  const later = tool(join(top, "later"));
  const env = { PATH: [berry, join(top, "later")].join(win ? ";" : ":"), BERRY_BIN_FOLDER: berry };
  assert.equal(findProgram("trail-tool", { env, cwd: join(top, "elsewhere") }), later);
});

test("findProgram (Windows): letter case and separators do not bring a skipped folder back", { skip: !win }, (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  tool(join(repo, "tools"));
  assert.equal(find(join(repo, "tools").toUpperCase(), repo), null);
  assert.equal(find(join(repo, "tools"), repo.toLowerCase().replace(/\\/g, "/")), null);
  tool(join(top, "Pkg", "Node_Modules", ".Bin"));
  assert.equal(find(join(top, "Pkg", "Node_Modules", ".Bin"), join(top, "elsewhere")), null, "Node_Modules\\.Bin as created");
  tool(join(top, "pkg2", "node_modules", ".bin"));
  assert.equal(find(join(top, "PKG2", "NODE_MODULES", ".BIN")), null, "NODE_MODULES\\.BIN as listed");
});

test("findProgram: a node_modules/.bin folder is passed over wherever it is, a link to one too", (t) => {
  const top = scratch(t);
  const other = join(top, "elsewhere");
  mkdirSync(other);
  const nm = join(top, "pkg", "node_modules", ".bin");
  tool(nm);
  assert.equal(find(nm, other), null, "an ancestor's or another tree's node_modules/.bin, as npx adds");
  symlinkSync(nm, join(top, "tools"), "junction");
  assert.equal(find(join(top, "tools"), other), null, "a link to a node_modules/.bin");
  const plain = tool(join(top, "lib", ".bin"));
  assert.equal(find(join(top, "lib", ".bin"), other), plain, "a .bin folder outside node_modules is used");
  const later = tool(join(top, "later"));
  assert.equal(find([nm, join(top, "later")].join(win ? ";" : ":"), other), later, "a later entry is still found");
});

test("findProgram: a filesystem root or the home folder as the working folder passes over only itself: folders under it are used", (t) => {
  const top = scratch(t);
  const bin = tool(join(top, "tools"));
  assert.equal(find(join(top, "tools"), parse(top).root), bin, "a service started in / or C:\\");
  const home = win ? "USERPROFILE" : "HOME";
  const was = process.env[home];
  process.env[home] = top;
  t.after(() => { if (was === undefined) delete process.env[home]; else process.env[home] = was; });
  assert.equal(find(join(top, "tools"), top), bin, "trail run in the home folder still finds ~/tools");
});

test("findProgram: a PATH entry that is the working folder is passed over, even when that is the home folder or a root", (t) => {
  const top = scratch(t);
  tool(top);
  const home = win ? "USERPROFILE" : "HOME";
  const was = process.env[home];
  process.env[home] = top;
  t.after(() => { if (was === undefined) delete process.env[home]; else process.env[home] = was; });
  assert.equal(find(top, top), null, "trail run in the home folder, with the home folder itself on PATH");
  const atRoot = (path: string, file: string) => findProgram("git", { platform: "linux", env: { PATH: path }, cwd: "/", isFile: has(file), ...asGiven });
  assert.equal(atRoot("/", "/git"), null, "a service started in /, with / on PATH");
  assert.equal(atRoot("/usr/bin", "/usr/bin/git"), "/usr/bin/git", "a folder under the root is still used");
});

test("findProgram: a program file that links into the working folder is passed over", (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  const planted = tool(repo);
  mkdirSync(join(top, "bin"));
  try {
    symlinkSync(planted, join(top, "bin", parse(planted).base), "file");
  } catch (e) {
    if (win && (e as NodeJS.ErrnoException).code === "EPERM") return t.skip("this Windows account cannot make file links");
    throw e;
  }
  assert.equal(find(join(top, "bin"), repo), null);
});

test("findProgram: a folder reached through a link into the working folder is passed over, though it links out again", (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  mkdirSync(repo);
  tool(join(top, "outside-bin"));
  symlinkSync(join(top, "outside-bin"), join(repo, "tools"), "junction");
  symlinkSync(repo, join(top, "alias"), "junction");
  assert.equal(find(join(top, "alias", "tools"), repo), null, "alias/tools is the checkout's tools link");
  assert.notEqual(find(join(top, "outside-bin"), repo), null, "the folder it links to, named as itself, is used");
});

test("findProgram: a program linked through a node_modules/.bin elsewhere, as Yarn classic installs globally, is used", (t) => {
  const top = scratch(t);
  const name = parse(tool(join(top, "yg", "node_modules", "pkg", "bin"))).base;
  mkdirSync(join(top, "yg", "node_modules", ".bin"));
  mkdirSync(join(top, "yp", "bin"), { recursive: true });
  try {
    symlinkSync(join("..", "pkg", "bin", name), join(top, "yg", "node_modules", ".bin", name), "file");
    symlinkSync(join("..", "..", "yg", "node_modules", ".bin", name), join(top, "yp", "bin", name), "file");
  } catch (e) {
    if (win && (e as NodeJS.ErrnoException).code === "EPERM") return t.skip("this Windows account cannot make file links");
    throw e;
  }
  assert.equal(find(join(top, "yp", "bin"), join(top, "elsewhere")), join(top, "yp", "bin", name));
});

test("findProgram (POSIX): .. after a link is taken from the link's target, as the system takes it", { skip: win }, (t) => {
  const top = scratch(t);
  mkdirSync(join(top, "a"));
  mkdirSync(join(top, "b", "sub"), { recursive: true });
  const bin = tool(join(top, "b", "bin"));
  symlinkSync(join(top, "b", "sub"), join(top, "a", "link"));
  assert.equal(find(`${top}/a/link/../bin`, join(top, "elsewhere")), bin);
});

test("a program not on PATH: spawnSync reports it, execFileSync and spawn throw, each saying so", () => {
  const env = { ...process.env, PATH: mkdtempSync(join(tmpdir(), "program-empty-")) };
  const r = spawnSync("trail-no-such-program", ["x"], { env, encoding: "utf8" });
  assert.equal(r.status, null);
  assert.equal((r.error as NodeJS.ErrnoException).code, "ENOENT");
  assert.equal(r.error?.message, "trail-no-such-program was not found on PATH outside the working folder and its subfolders");
  assert.throws(() => execFileSync("trail-no-such-program", [], { env }), { code: "ENOENT", message: "trail-no-such-program was not found on PATH outside the working folder and its subfolders" });
  assert.throws(() => spawn("trail-no-such-program", [], { env }), { code: "ENOENT" });
  rmSync(env.PATH, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("spawnSync(name, undefined, options) looks the name up in that options' PATH, as Node reads them", (t) => {
  const dir = scratch(t);
  copyFileSync(process.execPath, join(dir, win ? "trail-node.exe" : "trail-node"));
  const r = spawnSync("trail-node", undefined as unknown as string[], { env: { ...process.env, PATH: dir }, input: "process.exit(6)" });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 6);
});

test("openBrowser with no opener on PATH: the URL printed is the fallback, nothing throws", { skip: win }, async (t) => {
  const path = process.env.PATH;
  const off = process.env.GRAFT_NO_BROWSER;
  t.after(() => {
    process.env.PATH = path;
    if (off !== undefined) process.env.GRAFT_NO_BROWSER = off;
  });
  delete process.env.GRAFT_NO_BROWSER;
  process.env.PATH = scratch(t);
  openBrowser("http://127.0.0.1:9/");
  await new Promise((done) => setTimeout(done, 200)); // an 'error' event from a child would land here
});

test("(Windows) a path with no drive, which the child would take on its own folder's drive, is refused", { skip: !win }, () => {
  const noDrive = process.execPath.replace(/^[a-zA-Z]:/, "");
  assert.match(String(spawnSync(noDrive, ["-e", "process.exit(3)"]).error?.message), /was not started/);
});

test("a git.com refused for linking into the working folder does not hide a git.exe beside it", () => {
  const isFile = has("C:\\a\\git.com", "C:\\a\\git.exe");
  const folders = (file: string) => (file === "C:\\a\\git.com" ? ["C:\\repo"] : []);
  const found = findProgram("git", { platform: "win32", env: { PATH: "C:\\a" }, cwd: "C:\\repo", isFile, realpath: (dir: string) => dir, folders });
  assert.equal(found, "C:\\a\\git.exe");
});

test("admitted: a program path through a link to a node_modules/.bin or Yarn's bin folder elsewhere is refused", (t) => {
  const top = scratch(t);
  const other = join(top, "elsewhere");
  mkdirSync(other);
  const name = parse(tool(join(top, "pkg", "node_modules", ".bin"))).base;
  symlinkSync(join(top, "pkg", "node_modules", ".bin"), join(top, "alias"), "junction");
  assert.equal(admitted(join(top, "alias", name), { cwd: other }), false, "a link to a node_modules/.bin");
  tool(join(top, "berry"));
  symlinkSync(join(top, "berry"), join(top, "berry-alias"), "junction");
  const env = { ...process.env, BERRY_BIN_FOLDER: join(top, "berry") };
  assert.equal(admitted(join(top, "berry-alias", name), { cwd: other, env }), false, "a link to Yarn's bin folder");
  tool(join(top, "plain"));
  symlinkSync(join(top, "plain"), join(top, "plain-alias"), "junction");
  assert.equal(admitted(join(top, "plain-alias", name), { cwd: other }), true, "a link to an ordinary folder");
});

test("admitted: Yarn classic's global file links through its own node_modules/.bin still pass", (t) => {
  const top = scratch(t);
  const name = parse(tool(join(top, "yg", "node_modules", "pkg", "bin"))).base;
  mkdirSync(join(top, "yg", "node_modules", ".bin"));
  mkdirSync(join(top, "yp", "bin"), { recursive: true });
  try {
    symlinkSync(join("..", "pkg", "bin", name), join(top, "yg", "node_modules", ".bin", name), "file");
    symlinkSync(join("..", "..", "yg", "node_modules", ".bin", name), join(top, "yp", "bin", name), "file");
  } catch (e) {
    if (win && (e as NodeJS.ErrnoException).code === "EPERM") return t.skip("this Windows account cannot make file links");
    throw e;
  }
  assert.equal(admitted(join(top, "yp", "bin", name), { cwd: join(top, "elsewhere") }), true);
});

test("findProgram (Windows): a \\\\?\\ PATH entry to the checkout's link out of it is still the checkout's", { skip: !win }, (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  mkdirSync(repo);
  tool(join(top, "outside-bin"));
  symlinkSync(join(top, "outside-bin"), join(repo, "tools"), "junction");
  assert.equal(find(`\\\\?\\${join(repo, "tools")}`, repo), null);
});

test("findProgram (Windows): the checkout named through this machine's share is still the checkout's", { skip: !win }, (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  const name = parse(tool(join(repo, "tools"))).base;
  tool(join(top, "outside"));
  const [tools, shared, outside] = [join(repo, "tools"), repo, join(top, "outside")].map(viaShare);
  if (tools === null || shared === null || outside === null) return t.skip("this machine's administrative share cannot be reached");
  assert.equal(find(tools, repo), null, "a PATH entry through \\\\127.0.0.1\\<drive>$");
  assert.equal(find(join(repo, "tools"), shared), null, "the working folder through the share, the PATH entry by its drive");
  assert.equal(admitted(join(tools, name), { cwd: repo }), false, "a program path through the share");
  assert.notEqual(find(outside, repo), null, "a folder outside the checkout through the share is used");
});

/** Identities (`dev:ino`) of folders that need not exist; any other path has none, except this
 * process's working folder, which is always a working folder and has one on a volume of its own. */
const ids = (known: Record<string, string>) => {
  const all: Record<string, string> = { [win32.resolve(process.cwd())]: "9:1", [posix.resolve(process.cwd())]: "9:1", ...known };
  return (path: string) => all[path] ?? null;
};

test("findProgram: a folder that is the working folder by identity, or under it, is passed over however PATH spells it", () => {
  // \\srv\C$ is C:\ itself; \\srv\inner is C:\top\repo\inner and \\srv\near is C:\top\near, which no path above them shows;
  // \\srv\far is on another volume.
  const identity = ids({
    "C:\\": "1:1", "C:\\top": "1:2", "C:\\top\\repo": "1:3", "C:\\top\\repo\\bin": "1:4", "C:\\top\\other": "1:5",
    "\\\\srv\\C$\\": "1:1", "\\\\srv\\C$\\top": "1:2", "\\\\srv\\C$\\top\\repo": "1:3", "\\\\srv\\C$\\top\\repo\\bin": "1:4", "\\\\srv\\C$\\top\\other": "1:5",
    "\\\\srv\\inner\\": "1:6", "\\\\srv\\near\\": "1:7", "\\\\srv\\far\\": "2:1",
  });
  const look = (entry: string, cwd = "C:\\top\\repo") =>
    findProgram("git", { platform: "win32", env: { PATH: entry }, cwd, isFile: (f) => f.endsWith("\\git.exe"), ...asGiven, identity });
  assert.equal(look("\\\\srv\\C$\\top\\repo\\bin"), null, "the checkout's folder through a share");
  assert.equal(look("\\\\srv\\C$\\top\\repo"), null, "the checkout itself through a share");
  assert.equal(look("C:\\top\\repo\\bin", "\\\\srv\\C$\\top\\repo"), null, "the working folder through a share, the entry by its drive");
  assert.equal(look("\\\\srv\\C$\\top\\other"), "\\\\srv\\C$\\top\\other\\git.exe", "the same share outside the checkout is used");
  assert.equal(look("\\\\srv\\inner"), null, "a share whose root may stand inside the checkout, on its volume");
  assert.equal(look("\\\\srv\\near"), null, "a share on the checkout's volume that is not the volume's root: where it stands is unknown");
  assert.equal(look("\\\\srv\\far"), "\\\\srv\\far\\git.exe", "a share on another volume is used");
  assert.equal(look("\\\\srv\\near", "\\\\srv\\far"), "\\\\srv\\near\\git.exe", "a share on no working folder's volume is used");
});

test("findProgram: with a working folder of no identity, no share is used; drive folders still are", () => {
  // C:\top\repo has no identity (stat failed, or its file system gives no file number): a share could be it.
  const identity = ids({ "C:\\": "1:1", "D:\\": "2:1", "D:\\tools": "2:2", "\\\\srv\\far\\": "3:1" });
  const look = (entry: string) =>
    findProgram("git", { platform: "win32", env: { PATH: entry }, cwd: "C:\\top\\repo", isFile: (f) => f.endsWith("\\git.exe"), ...asGiven, identity });
  assert.equal(look("\\\\srv\\far"), null, "a share, which could name the working folder");
  assert.equal(look("D:\\tools"), "D:\\tools\\git.exe", "a folder on a drive, judged by spelling as before");
});

test("findProgram (Windows spelling): a drive letter whose root stands inside the checkout is judged by its real path", () => {
  // Z: is mapped to the share \\srv\inner (C:\top\repo\inner), so its real path is the share's; Y: is a subst
  // drive for C:\top\repo\inner and X: one for C:\top\other, whose real paths are on C:.
  const realpath = (path: string) => {
    for (const [from, to] of [["Z:\\", "\\\\srv\\inner\\"], ["Y:\\", "C:\\top\\repo\\inner\\"], ["X:\\", "C:\\top\\other\\"]]) {
      if (path.startsWith(from)) return to + path.slice(from.length);
    }
    return path;
  };
  const identity = ids({
    "C:\\": "1:1", "C:\\top": "1:2", "C:\\top\\repo": "1:3", "C:\\top\\repo\\inner": "1:6", "C:\\top\\other": "1:5",
    "\\\\srv\\inner\\": "1:6", "Z:\\": "1:6", "Y:\\": "1:6", "X:\\": "1:5",
  });
  const look = (entry: string) =>
    findProgram("git", { platform: "win32", env: { PATH: entry }, cwd: "C:\\top\\repo", isFile: (f) => f.endsWith("\\git.exe"), realpath, folders: () => [], identity });
  assert.equal(look("Z:\\bin"), null, "a mapped drive for a share inside the checkout");
  assert.equal(look("Y:\\tools"), null, "a subst drive for a folder inside the checkout");
  assert.equal(look("X:\\tools"), "C:\\top\\other\\tools\\git.exe", "a subst drive for a folder outside the checkout is used");
});

test("findProgram (POSIX): a folder that is the working folder by identity (a bind mount), or under it, is passed over; the root passes over only itself", () => {
  const identity = ids({ "/": "1:1", "/repo": "1:2", "/repo/bin": "1:3", "/mnt": "1:4", "/mnt/alias": "1:2", "/mnt/alias/bin": "1:3", "/opt": "1:5", "/opt/bin": "1:6" });
  const look = (path: string, cwd = "/repo") =>
    findProgram("git", { platform: "linux", env: { PATH: path }, cwd, isFile: (f) => f.endsWith("/git"), ...asGiven, identity });
  assert.equal(look("/mnt/alias/bin:/opt/bin"), "/opt/bin/git", "the checkout's bin through a bind mount is passed over");
  assert.equal(look("/mnt/alias"), null, "the checkout itself through a bind mount");
  assert.equal(look("/repo/bin", "/mnt/alias"), null, "the working folder through a bind mount, the entry by its own path");
  assert.equal(look("/opt/bin", "/"), "/opt/bin/git", "the root as the working folder passes over only itself");
});

test("findProgram (POSIX): a working folder written with .. after a link is also known by its real folder's identity", () => {
  // The system takes /r/lk/../wk, with lk a link to /deep/x, as /deep/wk; /mnt/b is a bind mount of /deep/wk.
  const identity = ids({ "/": "1:1", "/r/wk": "1:2", "/deep/wk": "1:3", "/mnt/b": "1:3", "/mnt": "1:4", "/opt/bin": "1:5", "/opt": "1:6" });
  const realpath = (dir: string) => (dir === "/r/lk/../wk" ? "/deep/wk" : dir);
  const found = findProgram("git", { platform: "linux", env: { PATH: "/mnt/b:/opt/bin" }, cwd: "/r/lk/../wk", isFile: (f) => f.endsWith("/git"), realpath, folders: () => [], identity });
  assert.equal(found, "/opt/bin/git");
});

test("admitted (POSIX): .. after a link in a program's path is taken from the link's target, as the system takes it", { skip: win }, (t) => {
  const top = scratch(t);
  const name = parse(tool(join(top, "deep", "node_modules", ".bin"))).base;
  mkdirSync(join(top, "deep", "node_modules", "x"));
  mkdirSync(join(top, "r"));
  symlinkSync(join(top, "deep", "node_modules", "x"), join(top, "r", "lk"));
  // The system opens deep/node_modules/.bin/<name>, a package runner's folder, though the path cleaned reads r/.bin.
  assert.equal(admitted(`${top}/r/lk/../.bin/${name}`, { cwd: join(top, "elsewhere") }), false);
  assert.equal(admitted(`${top}/gone/lk/../${name}`, { cwd: join(top, "elsewhere") }), false, "a program in a folder that does not exist");
});

test("admitted (Windows): .. is taken out of the path as written before links are followed, as Windows does", { skip: !win }, (t) => {
  const top = scratch(t);
  const repo = join(top, "repo");
  const b = join(top, "b");
  mkdirSync(repo);
  mkdirSync(b);
  mkdirSync(join(top, "d", "sub"), { recursive: true });
  const name = parse(tool(join(top, "d", "hop"))).base;
  tool(join(top, "outside"));
  symlinkSync(join(top, "d", "sub"), join(b, "alias"), "junction");
  symlinkSync(join(top, "outside"), join(repo, "bridge"), "junction");
  symlinkSync(join(repo, "bridge"), join(b, "hop"), "junction");
  // Windows opens b\hop\<name>, through the checkout's bridge; read link first, it would be d\hop\<name>.
  assert.equal(admitted(`${b}\\alias\\..\\hop\\${name}`, { cwd: repo }), false);
});

test("an absolute path and a shell command line pass through as given", () => {
  assert.equal(spawnSync(process.execPath, ["-e", "process.exit(3)"]).status, 3);
  // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- the shell is what this test checks; the command line is fixed
  const r = spawnSync(`"${process.execPath}" -e "process.exit(4)"`, [], { shell: true });
  assert.equal(r.status, 4);
});

/** Each src file that takes anything but types from child_process, and how. */
function childProcessImports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const isChildProcess = (node: ts.Node | undefined) => !!node && ts.isStringLiteralLike(node) && /^(node:)?child_process$/.test(node.text);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isChildProcess(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : undefined;
      const typesOnly = !!clause?.isTypeOnly || (!clause?.name && !!named && named.every((e) => e.isTypeOnly));
      if (!typesOnly) found.push(`import at line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    } else if (ts.isExportDeclaration(node) && isChildProcess(node.moduleSpecifier) && !node.isTypeOnly) {
      found.push("re-export");
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) && isChildProcess(node.arguments[0])) {
      found.push(`${node.expression.getText()}() at line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("code trail writes out as text (hook shims, generated extensions) never starts a program by bare name", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const bare = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|exec)\(\s*(['"`])[^'"`/\\]+\1/;
  const offenders: string[] = [];
  for (const name of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts")) continue;
    const file = join(src, name);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const text = ts.isStringLiteralLike(node) ? node.text
        : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("${}")
        : undefined;
      const m = text === undefined ? null : bare.exec(text);
      if (m) offenders.push(`${name.replace(/\\/g, "/")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${m[0]}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(offenders, []);
});

test("only util/program.ts takes child_process: every other module starts programs through it", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const offenders: string[] = [];
  for (const name of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    const rel = name.replace(/\\/g, "/");
    if (!rel.endsWith(".ts") || rel === "util/program.ts") continue;
    for (const how of childProcessImports(join(src, name))) offenders.push(`${rel}: ${how}`);
  }
  assert.deepEqual(offenders, []);
  assert.equal(childProcessImports(join(src, "util", "program.ts")).length, 2, "the scan sees program.ts's own import and re-export");
});
