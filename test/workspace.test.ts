import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import { writeGraph, wiringPath } from "../src/graph/write.js";
import { contextDirFor } from "../src/context/node-file.js";
import {
  readWorkspace,
  writeWorkspace,
  loadWorkspaceGraphs,
  coverageNote,
  migrationNote,
  splitWorkspace,
  federateAsk,
  federateCheck,
  federateCallers,
  federateGrep,
  federateSkeleton,
  isWorkspaceBuildRoot,
  workspaceRepos,
} from "../src/graph/workspace.js";
import { formatAsk } from "../src/ask/ask.js";
import { grepGraph } from "../src/search/grep.js";
import { callTool } from "../src/mcp/tools.js";
import type { GraphV1 } from "../src/graph/types.js";
import { linkWorktree, runCli } from "./helpers.js";

/** A parent dir with git children (each a `.git` dir + one source file). */
function workspaceFx(children: Record<string, Record<string, string>>): string {
  const parent = mkdtempSync(join(tmpdir(), "ws-"));
  for (const [child, files] of Object.entries(children)) {
    mkdirSync(join(parent, child, ".git"), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const path = join(parent, child, name);
      mkdirSync(join(path, ".."), { recursive: true }); // create nested dirs (e.g. src/gateway.ts)
      writeFileSync(path, content);
    }
  }
  return parent;
}

/** Build every git child into its own graft/, then write the workspace index. */
async function buildWorkspace(parent: string): Promise<{ children: string[]; migrated: boolean }> {
  return splitWorkspace(parent, undefined, async (childDir) => {
    await buildGraph(childDir);
  });
}

const REPOS = {
  repoA: { "a.ts": "export function alphaHandler() { return helperThing(); }\nfunction helperThing() { return 1; }\n" },
  repoB: { "b.ts": "export function betaHandler() { return 2; }\n" },
};

const GREP_REPOS = {
  repoA: {
    "src/a.ts": REPOS.repoA["a.ts"],
    "src-extra/extra.ts": "export function outsideHandler() { return 3; }\n",
  },
  repoAB: { "a.ts": "export function siblingHandler() { return 4; }\n" },
  repoB: REPOS.repoB,
  repoEmpty: {},
};

/** N unrelated functions, to pad a child's corpus to a realistic size so
 * coverage/idf reflect scale (junk coverage rises with corpus size). */
function pad(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += `export function pad${i}Widget() { const v${i} = ${i}; return v${i}; }\n`;
  return s;
}

test("isWorkspaceBuildRoot: ≥2 git children, no own .git → workspace", () => {
  const p = workspaceFx(REPOS);
  assert.equal(isWorkspaceBuildRoot(p), true);
  rmSync(p, { recursive: true, force: true });
});

test("isWorkspaceBuildRoot: own .git (submodules) → NOT a workspace", () => {
  const p = workspaceFx(REPOS);
  mkdirSync(join(p, ".git"), { recursive: true });
  assert.equal(isWorkspaceBuildRoot(p), false);
  rmSync(p, { recursive: true, force: true });
});

test("workspaceRepos: a linked worktree beside its main checkout is not a second repo", () => {
  const p = workspaceFx({ app: {}, lib: {} });
  linkWorktree(join(p, "app"), join(p, "a-feature")); // sorts before its main checkout
  linkWorktree(join(p, "app"), join(p, "z-feature"));
  assert.deepEqual(workspaceRepos(p).sort(), ["app", "lib"]);
  rmSync(p, { recursive: true, force: true });
});

test("workspaceRepos: a folder of worktrees keeps one child per repository", () => {
  const mains = workspaceFx({ one: {}, two: {} });
  const p = mkdtempSync(join(tmpdir(), "ws-"));
  linkWorktree(join(mains, "one"), join(p, "one-b"));
  linkWorktree(join(mains, "one"), join(p, "one-a"));
  linkWorktree(join(mains, "two"), join(p, "two-a"));
  assert.deepEqual(workspaceRepos(p).sort(), ["one-a", "two-a"]);
  rmSync(mains, { recursive: true, force: true });
  rmSync(p, { recursive: true, force: true });
});

test("workspaceRepos: a `.git` file that is no linked worktree is a repo of its own", () => {
  const p = mkdtempSync(join(tmpdir(), "ws-"));
  mkdirSync(join(p, "sub"));
  mkdirSync(join(p, "split"));
  writeFileSync(join(p, "sub", ".git"), "gitdir: ../../super/.git/modules/sub\n");
  writeFileSync(join(p, "split", ".git"), "gitdir: /elsewhere/split.git\n");
  assert.deepEqual(workspaceRepos(p).sort(), ["split", "sub"]);
  rmSync(p, { recursive: true, force: true });
});

test("a repo beside its linked worktree is a workspace of one, not one pooled graph", () => {
  const p = workspaceFx({ repoA: { "src/a.ts": "export const a = 1;\n" } });
  linkWorktree(join(p, "repoA"), join(p, "feature"));
  writeFileSync(join(p, "feature", "a.ts"), "export const a = 1;\n");
  const build = runCli(["build", p]);
  assert.equal(build.status, 0, build.describe());
  assert.deepEqual(readWorkspace(p)?.children, ["repoA"]);
  assert.equal(existsSync(wiringPath(contextDirFor(p))), false, "no graph of both checkouts at the parent");
  rmSync(p, { recursive: true, force: true });
});

test("a folder of linked worktrees stays a workspace, also on a rebuild", async () => {
  const mains = workspaceFx({ repoA: {}, repoB: {} });
  const p = mkdtempSync(join(tmpdir(), "ws-"));
  linkWorktree(join(mains, "repoA"), join(p, "a"));
  linkWorktree(join(mains, "repoB"), join(p, "b"));
  writeFileSync(join(p, "a", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(p, "b", "b.ts"), "export const b = 1;\n");
  assert.equal(isWorkspaceBuildRoot(p), true);
  assert.deepEqual((await buildWorkspace(p)).children, ["a", "b"]);
  // workspace.json now exists, so this rebuild comes straight back through the split.
  assert.deepEqual((await buildWorkspace(p)).children, ["a", "b"]);
  rmSync(mains, { recursive: true, force: true });
  rmSync(p, { recursive: true, force: true });
});

test("child built via parent is byte-identical to building it standalone", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const childGraft = contextDirFor(join(p, "repoA"));
  const viaParent = readFileSync(wiringPath(childGraft), "utf8");

  // Rebuild the same child standalone — deterministic writer, same source.
  rmSync(childGraft, { recursive: true, force: true });
  await buildGraph(join(p, "repoA"));
  const standalone = readFileSync(wiringPath(childGraft), "utf8");

  assert.equal(viaParent, standalone);
  rmSync(p, { recursive: true, force: true });
});

test("workspace.json lists both children; parent holds no mega-graph", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const ws = readWorkspace(p);
  assert.deepEqual(ws, { version: 1, children: ["repoA", "repoB"] });
  // Parent graft holds ONLY workspace.json — no .graph/wiring.json.
  assert.equal(existsSync(wiringPath(contextDirFor(p))), false);
  assert.equal(existsSync(join(contextDirFor(p), "workspace.json")), true);
  rmSync(p, { recursive: true, force: true });
});

test("ask at the parent federates hits from both children, labeled <child>/", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const r = federateAsk(p, undefined, "handler", { limit: 8 });
  const text = formatAsk(r);
  assert.ok(text.includes("[repoA/]"), `expected repoA label:\n${text}`);
  assert.ok(text.includes("[repoB/]"), `expected repoB label:\n${text}`);
  // Pointers are child-prefixed so they open from the parent.
  assert.ok(r.hits.some((h) => h.pointer.startsWith("repoA/")));
  assert.ok(r.hits.some((h) => h.pointer.startsWith("repoB/")));
  rmSync(p, { recursive: true, force: true });
});

test("workspace ask applies file-first selection after cross-repo fusion", async () => {
  const p = workspaceFx({
    repoA: {
      "a.ts":
        `export function quartzAlphaA() { return "quartz"; }\n` +
        `export function quartzBetaA() { return "quartz"; }\n` +
        `export function quartzGammaA() { return "quartz"; }\n`,
      "b.ts": `export function quartzOmegaB() { return "quartz"; }\n`,
    },
    repoB: {
      // Same basename as repoA proves child identity is part of the group key.
      "a.ts":
        `export function quartzAlphaC() { return "quartz"; }\n` +
        `export function quartzBetaC() { return "quartz"; }\n`,
      "d.ts": `export function quartzOmegaD() { return "quartz"; }\n`,
    },
  });
  try {
    await buildWorkspace(p);
    const r = federateAsk(p, undefined, "quartz", {
      limit: 8,
      graphRank: false,
      fileTopLock: false,
    });
    const files = r.hits.map((hit) => hit.pointer.replace(/:L\d+-L\d+$/, ""));
    const firstPass = [...new Set(files)];

    assert.deepEqual(files.slice(0, firstPass.length), [
      "repoA/a.ts",
      "repoB/a.ts",
      "repoB/d.ts",
      "repoA/b.ts",
    ], "selection runs after raw child results have established the fused file order");
    assert.ok(files.slice(firstPass.length).includes("repoA/a.ts"), "later rounds retain sibling spans");
    assert.ok(files.slice(firstPass.length).includes("repoB/a.ts"), "same-path files in different children stay distinct");
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("default file-aware fusion locks the exact workspace top before projecting span queues", async () => {
  const p = workspaceFx({
    repoA: {
      "a.ts":
        `export function quartzAlphaA() { return "quartz"; }\n` +
        `export function quartzBetaA() { return "quartz"; }\n` +
        `export function quartzGammaA() { return "quartz"; }\n`,
      "b.ts": `export function quartzOmegaB() { return "quartz"; }\n`,
    },
    repoB: {
      "a.ts":
        `export function quartzAlphaC() { return "quartz"; }\n` +
        `export function quartzBetaC() { return "quartz"; }\n`,
      "d.ts": `export function quartzOmegaD() { return "quartz"; }\n`,
    },
  });
  try {
    await buildWorkspace(p);
    const baseline = federateAsk(p, undefined, "quartz", {
      limit: 8,
      graphRank: false,
      fileTopLock: false,
    });
    const a5 = federateAsk(p, undefined, "quartz", {
      limit: 8,
      graphRank: false,
      source: true,
    });
    const explicitA5 = federateAsk(p, undefined, "quartz", {
      limit: 8,
      graphRank: false,
      source: true,
      fileTopLock: true,
    });

    assert.deepEqual(
      a5,
      explicitA5,
      "the workspace default route is exactly the explicit file-aware configuration",
    );

    assert.deepEqual(
      {
        kind: a5.hits[0].kind,
        title: a5.hits[0].title,
        pointer: a5.hits[0].pointer,
        score: a5.hits[0].score,
        scope: a5.hits[0].scope,
      },
      {
        kind: baseline.hits[0].kind,
        title: baseline.hits[0].title,
        pointer: baseline.hits[0].pointer,
        score: baseline.hits[0].score,
        scope: baseline.hits[0].scope,
      },
      "the parent lock reproduces the exact pre-file-RRF workspace top",
    );

    const files = a5.hits.map((hit) => hit.pointer.replace(/:L\d+-L\d+$/, ""));
    const firstDuplicate = files.findIndex(
      (file, index) => files.indexOf(file) !== index,
    );
    assert.equal(firstDuplicate, 4, "all four child/file documents emit before a tail span");
    assert.equal(new Set(files.slice(0, firstDuplicate)).size, 4);
    assert.ok(files.includes("repoA/a.ts"));
    assert.ok(files.includes("repoB/a.ts"), "same relative paths in different children remain distinct");
    assert.ok(files.slice(firstDuplicate).includes("repoA/a.ts"));
    assert.ok(files.slice(firstDuplicate).includes("repoB/a.ts"));
    const repoBTailScores = a5.hits
      .filter((hit) => hit.pointer.replace(/:L\d+-L\d+$/, "") === "repoB/a.ts")
      .map((hit) => hit.score);
    assert.ok(repoBTailScores.length > 1, "fixture reaches a non-locked queue tail");
    assert.equal(
      new Set(repoBTailScores).size,
      1,
      "every projected span in a non-locked file keeps the same cross-child RRF score",
    );
    const federated = new Set(a5.scopes?.federated ?? []);
    assert.ok(
      a5.scopes?.alsoMatched.every((match) => !federated.has(match.scope)),
      "a locked or otherwise federated scope is never also reported as gated out",
    );
    assert.ok(
      a5.hits.filter((hit) => hit.kind === "symbol").every((hit) => hit.code?.includes("function")),
      "source mode inlines both file leaders and queue tails",
    );
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("file-union admission preserves the workspace baseline top-lock survivor set", async () => {
  const p = workspaceFx({
    repoStrong: {
      "strong.ts": `export function alphaBetaGamma() { return "alpha beta gamma"; }\n`,
    },
    repoDistributed: {
      "distributed.ts":
        `export function neutralOne() { return "alpha"; }\n` +
        `export function neutralTwo() { return "beta"; }\n` +
        `export function neutralThree() { return "gamma"; }\n`,
    },
  });
  try {
    await buildWorkspace(p);
    const baseline = federateAsk(p, undefined, "alpha beta gamma", {
      limit: 8,
      graphRank: false,
      fileTopLock: false,
    });
    assert.ok(baseline.hits.every((hit) => hit.scope?.startsWith("repoStrong")));
    assert.ok(baseline.scopes?.alsoMatched.some((match) => match.scope === "repoDistributed"));

    const a5 = federateAsk(p, undefined, "alpha beta gamma", {
      limit: 8,
      graphRank: false,
    });
    assert.deepEqual(
      {
        title: a5.hits[0].title,
        pointer: a5.hits[0].pointer,
        score: a5.hits[0].score,
        scope: a5.hits[0].scope,
      },
      {
        title: baseline.hits[0].title,
        pointer: baseline.hits[0].pointer,
        score: baseline.hits[0].score,
        scope: baseline.hits[0].scope,
      },
      "the lock is computed from the original baseline participation gate",
    );
    assert.ok(
      a5.hits.some((hit) => hit.scope?.startsWith("repoDistributed")),
      "file union may admit a newly coherent child into ranks below the lock",
    );
    assert.ok(!a5.scopes?.alsoMatched.some((match) => match.scope === "repoDistributed"));
    const excluded = new Set(a5.scopes?.alsoMatched.map((match) => match.scope) ?? []);
    assert.ok(
      a5.hits.every((hit) => !excluded.has(hit.scope?.split("/")[0] ?? "")),
      "the baseline top lock never resurrects a child reported as gated out",
    );
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("ask inside a single child = standalone (no federation scopes)", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const { ask } = await import("../src/ask/ask.js");
  const r = ask(join(p, "repoA"), "handler", {});
  assert.equal(r.scopes, undefined); // single-scope repo → no scope labels
  assert.ok(r.hits.length > 0);
  assert.ok(!r.hits.some((h) => h.pointer.startsWith("repoA/"))); // paths are child-relative
  rmSync(p, { recursive: true, force: true });
});

test("migration: mega-graph parent split → .graph removed, workspace.json written, exact note", async () => {
  const p = workspaceFx(REPOS);
  // Pre-seed a hand-built combined mega-graph at the parent.
  const mega: GraphV1 = {
    meta: { version: 1, nodeCount: 0, edgeCount: 0, languages: [] },
    nodes: [],
    edges: [],
  };
  writeGraph(mega, contextDirFor(p));
  assert.equal(existsSync(wiringPath(contextDirFor(p))), true);

  const { migrated } = await buildWorkspace(p);
  assert.equal(migrated, true);
  assert.equal(existsSync(wiringPath(contextDirFor(p))), false); // mega-graph gone
  assert.equal(existsSync(join(contextDirFor(p), "workspace.json")), true);

  assert.equal(
    migrationNote(["repoA", "repoB"]),
    "⚠ this folder contains 2 separate git repos — splitting: each repo now gets its own committable graft/ (repoA/graft/, repoB/graft/); the combined graph here is replaced by a workspace index. Queries from here now search all repos, fairly.",
  );
  rmSync(p, { recursive: true, force: true });
});

test("check federation: OK when all in sync, STALE + not-ok when a child drifts", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);

  const fresh = await federateCheck(p);
  assert.equal(fresh.ok, true);
  assert.ok(fresh.text.includes("repoA/: OK"));
  assert.ok(fresh.text.includes("repoB/: OK"));

  // Change repoA's code WITHOUT rebuilding → present-and-stale.
  writeFileSync(join(p, "repoA", "a.ts"), "export function alphaHandler() { return 99; }\nexport function newlyAdded() { return 0; }\n");
  const drifted = await federateCheck(p);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.text.includes("repoA/: STALE"));
  rmSync(p, { recursive: true, force: true });
});

test("callers federation resolves a symbol per child, grouped", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const { text, found } = federateCallers(p, undefined, "helperThing", {});
  assert.equal(found, true);
  assert.ok(text.includes("## repoA/"));
  rmSync(p, { recursive: true, force: true });
});

test("workspace callers --json federates with child-prefixed paths and reports unbuilt repos on stderr", async () => {
  const p = workspaceFx(REPOS);
  try {
    await buildWorkspace(p);
    rmSync(contextDirFor(join(p, "repoB")), { recursive: true, force: true });
    const r = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "callers", "helperThing", p, "--json", "--no-refresh"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.query, "helperThing");
    assert.deepEqual(out.matches.map((m: { symbol: { path: string } }) => m.symbol.path), ["repoA/a.ts"]);
    assert.deepEqual(out.matches[0].hits.map((h: { name: string; path: string }) => [h.name, h.path]), [["alphaHandler", "repoA/a.ts"]]);
    assert.match(r.stderr, /1 of 2 workspace repos have graphs.*repoB/);
    assert.ok(out.saved.files >= 1);
    const missing = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "callers", "noSuchSymbol", p, "--json", "--no-refresh"], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /no symbol "noSuchSymbol" in any of the 1 workspace repo/);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace callers --json gives each child's hits and sums their savings", async () => {
  const p = workspaceFx({ repoA: REPOS.repoA, repoC: { "c.ts": REPOS.repoA["a.ts"] } });
  try {
    await buildWorkspace(p);
    const json = (dir: string) => JSON.parse(execFileSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "callers", "helperThing", dir, "--json", "--no-refresh"], { encoding: "utf8" }));
    const out = json(p);
    assert.deepEqual(out.matches.map((m: { symbol: { path: string }; hits: { path: string }[] }) => [m.symbol.path, m.hits.map((h) => h.path)]),
      [["repoA/a.ts", ["repoA/a.ts"]], ["repoC/c.ts", ["repoC/c.ts"]]]);
    const [a, c] = [json(join(p, "repoA")).saved, json(join(p, "repoC")).saved];
    assert.deepEqual(out.saved, { files: a.files + c.files, baselineChars: a.baselineChars + c.baselineChars });
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace callers scopes --in to a child as grep does, and rejects a bad --direction or --depth", async () => {
  const p = workspaceFx(GREP_REPOS);
  try {
    await buildWorkspace(p);
    const cli = (...extra: string[]) => spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "callers", "helperThing", p, "--json", "--no-refresh", ...extra], { encoding: "utf8" });
    for (const scope of ["repoA", "repoA/src", "./repoA/src/"]) {
      const r = cli("--in", scope);
      assert.equal(r.status, 0, `${scope}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout).matches.map((m: { symbol: { path: string } }) => m.symbol.path), ["repoA/src/a.ts"]);
    }
    for (const [extra, error] of [
      [["--in", "repo"], /no workspace repo "repo".*repoA.*repoB/s],
      [["--in", "repoA/nowhere"], /nothing indexed under/],
      [["--in", "repoB"], /no symbol "helperThing" in repoB\/ —/],
      [["--in", "repoEmpty"], /no symbol "helperThing" in repoEmpty\/ —/],
      [["--direction", "sideways"], /--direction must be "in" or "out", got "sideways"/],
      [["--depth", "abc"], /--depth must be a positive number or "all", got "abc"/],
    ] as const) {
      const r = cli(...extra);
      assert.equal(r.status, 1, extra.join(" "));
      assert.equal(r.stdout, "");
      assert.match(r.stderr, error);
    }
    const text = federateCallers(p, undefined, "helperThing", { in: "repoA/src" });
    assert.equal(text.found, true);
    assert.match(text.text, /## repoA\//);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace graft_trace_calls walks depth \"all\" as the single-repository tool does", async () => {
  const p = workspaceFx({
    repoA: { "a.ts": "export function top() { return mid(); }\nfunction mid() { return leaf(); }\nfunction leaf() { return 1; }\n" },
    repoB: REPOS.repoB,
  });
  try {
    await buildWorkspace(p);
    const direct = await callTool(p, "graft_trace_calls", { symbol: "leaf" });
    assert.equal(direct.isError, false);
    assert.match(direct.text, /^  a\.ts: mid L2$/m);
    assert.doesNotMatch(direct.text, /top L/);
    const all = await callTool(p, "graft_trace_calls", { symbol: "leaf", depth: "all" });
    assert.equal(all.isError, false);
    assert.match(all.text, /^  a\.ts: mid L2 \[depth 1\], top L1 \[depth 2\]$/m);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace graft_trace_calls refuses a direction outside \"in\" and \"out\"", async () => {
  const p = workspaceFx(REPOS);
  try {
    await buildWorkspace(p);
    const r = await callTool(p, "graft_trace_calls", { symbol: "helperThing", direction: "callees" });
    assert.equal(r.isError, true);
    assert.match(r.text, /direction must be "in" or "out", got "callees"/);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("grep federation merges groups across children with child-prefixed paths", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const { result } = federateGrep(p, undefined, "Handler", { ignoreCase: true });
  assert.ok(result.totalHits >= 2);
  const paths = result.groups.map((g) => g.path);
  assert.ok(paths.some((p) => p.startsWith("repoA/")));
  assert.ok(paths.some((p) => p.startsWith("repoB/")));
  rmSync(p, { recursive: true, force: true });
});

test("workspace grep scopes to an exact child and its indexed paths", async () => {
  const p = workspaceFx(GREP_REPOS);
  try {
    await buildWorkspace(p);
    const graph = loadWorkspaceGraphs(p).loaded.find((r) => r.child === "repoA")!.graph;
    for (const [scope, childIn] of [
      ["repoA", undefined],
      ["repoA/", undefined],
      ["repoA/src", "src"],
      ["./repoA/src/", "src"],
      [join("repoA", "src"), "src"],
    ]) {
      const { result } = federateGrep(p, undefined, "Handler", { in: scope });
      const standalone = grepGraph(graph, join(p, "repoA"), "Handler", { in: childIn });
      assert.equal(result.filesSearched, standalone.filesSearched);
      assert.equal(result.totalHits, standalone.totalHits);
      assert.deepEqual(result.truncated, standalone.truncated);
      assert.deepEqual(result.saved, standalone.saved);
      assert.deepEqual(result.groups.map((g) => g.path).sort(), childIn
        ? ["repoA/src/a.ts"]
        : ["repoA/src-extra/extra.ts", "repoA/src/a.ts"]);
      assert.ok(result.groups.every((g) => g.symbol?.path === g.path));
    }
    assert.throws(() => federateGrep(p, undefined, "Handler", { in: "repo" }),
      /no workspace repo "repo".*repoA.*repoAB.*repoB.*repoEmpty/s);
    assert.throws(() => federateGrep(p, undefined, "Handler", { in: "repoA/nowhere" }),
      /nothing indexed under/);
    const empty = federateGrep(p, undefined, "Handler", { in: "repoEmpty" });
    assert.equal(empty.result.totalHits, 0);
    assert.equal(empty.result.filesSearched, 0);
    assert.equal(empty.coverage, "");
    const ask = federateAsk(p, undefined, "handler", { in: "./repoA/src/" });
    assert.ok(ask.hits.length > 0);
    assert.ok(ask.hits.every((hit) => hit.pointer.startsWith("repoA/src/")));
    assert.throws(() => federateAsk(p, undefined, "handler", { in: "repoA/nowhere" }),
      /nothing indexed under "nowhere\/"/);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace grep CLI forwards scopes and rejects invalid paths", async () => {
  const p = workspaceFx(GREP_REPOS);
  try {
    await buildWorkspace(p);
    const args = ["--import", "tsx", "src/cli.ts", "grep", "Handler", p];
    const stdout = execFileSync(process.execPath,
      [...args, "--in", "repoA/src", "--json", "--no-refresh"], { encoding: "utf8" });
    const result = JSON.parse(stdout);
    assert.equal(result.filesSearched, 1);
    assert.equal(result.totalHits, 1);
    assert.deepEqual(result.groups.map((g: { path: string }) => g.path), ["repoA/src/a.ts"]);
    for (const [scope, error] of [
      ["repo", /no workspace repo "repo".*repoA.*repoB/s],
      ["repoA/nowhere", /nothing indexed under/],
    ] as const) {
      const invalid = spawnSync(process.execPath,
        [...args, "--in", scope, "--json", "--no-refresh"], { encoding: "utf8" });
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, error);
    }
    const noHits = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "grep", "absent-needle", p,
        "--in", "repoA/src", "--json", "--no-refresh"], { encoding: "utf8" });
    assert.equal(noHits.status, 0);
    assert.equal(JSON.parse(noHits.stdout).totalHits, 0);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace map --json gives each repository's own map, paths prefixed, and names an unbuilt one", async () => {
  const p = workspaceFx(REPOS);
  try {
    await buildWorkspace(p);
    const map = (dir: string) => spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "map", dir, "--json", "--no-refresh"], { encoding: "utf8" });
    const both = map(p);
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(JSON.parse(both.stdout).repos.map((x: { repo: string }) => x.repo), ["repoA", "repoB"]);
    assert.deepEqual(JSON.parse(both.stdout).missing, []);
    rmSync(contextDirFor(join(p, "repoB")), { recursive: true, force: true });
    const r = map(p);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.repos.map((x: { repo: string }) => x.repo), ["repoA"]);
    assert.deepEqual(out.missing, ["repoB"]);
    assert.match(r.stderr, /1 of 2 workspace repos have graphs.*repoB/);
    const { index, ...own } = JSON.parse(map(join(p, "repoA")).stdout);
    assert.deepEqual(index, { state: "fresh" }, "a repository's own map says its graph is current");
    assert.ok(own.hotspots.length > 0 && own.dirs.length > 0);
    const unprefix = (s: string) => s.replace(/"path": "repoA\//g, '"path": "');
    assert.ok(!/"path": "(?!repoA\/)/.test(JSON.stringify(out.repos[0].map, null, 1)), "every path is prefixed");
    assert.deepEqual(JSON.parse(unprefix(JSON.stringify(out.repos[0].map, null, 1))), own);

    rmSync(contextDirFor(join(p, "repoA")), { recursive: true, force: true });
    const none = map(p);
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(JSON.parse(none.stdout), { repos: [], missing: ["repoA", "repoB"] });
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace ask exits 1, and graft_find_code errors, on a sub-scope with nothing indexed", async () => {
  const p = workspaceFx(GREP_REPOS);
  try {
    await buildWorkspace(p);
    const r = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "ask", "handler", p, "--in", "repoA/nowhere", "--no-refresh"], { encoding: "utf8" });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /nothing indexed under "nowhere\/"/);
    const tool = await callTool(p, "graft_find_code", { query: "handler", in: "repoA/nowhere" });
    assert.equal(tool.isError, true);
    assert.match(tool.text, /nothing indexed under "nowhere\/"/);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace grep --json names a repository without a graph on stderr", async () => {
  const p = workspaceFx(REPOS);
  try {
    await buildWorkspace(p);
    rmSync(contextDirFor(join(p, "repoB")), { recursive: true, force: true });
    const r = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "grep", "Handler", p, "--json", "--no-refresh"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).groups.map((g: { path: string }) => g.path), ["repoA/a.ts"]);
    assert.match(r.stderr, /1 of 2 workspace repos have graphs.*repoB/);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("workspace graft_find_all forwards scopes and returns scope errors", async () => {
  const p = workspaceFx(GREP_REPOS);
  try {
    await buildWorkspace(p);
    const result = await callTool(p, "graft_find_all", { pattern: "Handler", in: "repoA/src" });
    assert.equal(result.isError, false);
    assert.match(result.text, /repoA\/src\/a\.ts/);
    assert.doesNotMatch(result.text, /repoB\/|repoAB\/|src-extra/);
    for (const [scope, error] of [
      ["repo", /no workspace repo "repo".*repoA.*repoB/s],
      ["repoA/nowhere", /nothing indexed under/],
    ] as const) {
      const invalid = await callTool(p, "graft_find_all", { pattern: "Handler", in: scope });
      assert.equal(invalid.isError, true);
      assert.match(invalid.text, error);
    }
    const noHits = await callTool(p, "graft_find_all", { pattern: "absent-needle", in: "repoA/src" });
    assert.equal(noHits.isError, false);
  } finally {
    rmSync(p, { recursive: true, force: true });
  }
});

test("one unbuilt child is surfaced, not silently skipped", async () => {
  const p = workspaceFx({
    ...REPOS,
    repoC: { "c.ts": "export function gammaHandler() { return 3; }\n" },
  });
  await buildWorkspace(p);
  // Simulate repoC never having been built.
  rmSync(contextDirFor(join(p, "repoC")), { recursive: true, force: true });

  const wg = loadWorkspaceGraphs(p);
  assert.deepEqual(wg.loaded.map((l) => l.child), ["repoA", "repoB"]);
  assert.deepEqual(wg.missing, ["repoC"]);
  assert.equal(
    coverageNote(wg),
    "2 of 3 workspace repos have graphs; run graft build to cover repoC",
  );
  const scoped = federateGrep(p, undefined, "Handler", { in: "repoC" });
  assert.equal(scoped.result.filesSearched, 0);
  assert.equal(scoped.result.totalHits, 0);
  assert.equal(scoped.coverage, coverageNote(wg));
  rmSync(p, { recursive: true, force: true });
});

const JUNK = {
  repoA: { "a.ts": "export function invoiceTotalTaxBreakdown() { return sumLineItems(); }\nfunction sumLineItems() { return 0; }\n" },
  repoB: { "b.ts": "export function renderPanel() { const total = 0; return total; }\nfunction helper() { return 1; }\n" },
};

test("federated ask: a junk-body-token child is gated out of the ranking, into alsoMatched", async () => {
  const p = workspaceFx(JUNK);
  await buildWorkspace(p);
  // repoA genuinely matches all query terms (coverage 1.0); repoB matches only
  // the incidental body token "total" (coverage ~0.19) → below 0.25×best.
  const r = federateAsk(p, undefined, "invoice total tax breakdown", { limit: 8 });
  const titles = r.hits.map((h) => h.title);
  assert.ok(titles.some((t) => t.startsWith("invoiceTotalTaxBreakdown")), "repoA genuine hit federates");
  assert.ok(!titles.some((t) => t.startsWith("renderPanel")), `junk hit must NOT federate:\n${titles.join("\n")}`);
  assert.ok(r.hits.every((h) => h.scope!.startsWith("repoA")), "only repoA federates");
  assert.deepEqual(r.scopes?.alsoMatched.map((m) => m.scope), ["repoB"], "junk child reported in alsoMatched");
  const a5 = federateAsk(p, undefined, "invoice total tax breakdown", {
    limit: 8,
    fileTopLock: true,
  });
  assert.ok(a5.hits.some((hit) => hit.title.startsWith("invoiceTotalTaxBreakdown")));
  assert.ok(!a5.hits.some((hit) => hit.title.startsWith("renderPanel")));
  assert.deepEqual(
    a5.scopes?.alsoMatched.map((match) => match.scope),
    ["repoB"],
    "file-aware ranking gates on fresh top-file coverage instead of stale metadata",
  );
  rmSync(p, { recursive: true, force: true });
});

test("federated ask: a genuinely-shared query still federates both children", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const r = federateAsk(p, undefined, "handler", { limit: 8 });
  const scopeSet = new Set(r.hits.map((h) => h.scope!.split("/")[0]));
  assert.ok(scopeSet.has("repoA") && scopeSet.has("repoB"), "both children federate a shared term");
  rmSync(p, { recursive: true, force: true });
});

test("federated ask: --in <child> narrows to that child; --in <unknown> errors listing repos", async () => {
  const p = workspaceFx(REPOS);
  await buildWorkspace(p);
  const scoped = federateAsk(p, undefined, "handler", { limit: 8, in: "repoA" });
  assert.ok(scoped.hits.length > 0);
  assert.ok(scoped.hits.every((h) => h.scope!.startsWith("repoA")), "--in repoA excludes repoB");
  // trailing slash tolerated, same as single-repo --in
  assert.ok(federateAsk(p, undefined, "handler", { in: "repoA/" }).hits.every((h) => h.scope!.startsWith("repoA")));
  assert.throws(
    () => federateAsk(p, undefined, "handler", { in: "nope" }),
    /no workspace repo "nope".*repoA.*repoB/s,
  );
  rmSync(p, { recursive: true, force: true });
});

test("federated ask: explicit --in <weak child> bypasses the cross-child gate (footer hint is reachable)", async () => {
  // repoJunk matches `position` only in a body token — gated OUT of the fused
  // ranking and reported in alsoMatched with a `narrow with --in repoJunk` hint.
  // Following that hint (--in repoJunk) MUST return repoJunk's hits, not empty:
  // an explicit single-child scope has no cross-child fairness concern.
  const p = workspaceFx({
    repoStrong: { "m.ts": "export function scrollbarOverlay() { return computeThumb(); }\nfunction computeThumb() { return 1; }\n" },
    repoJunk: { "m.ts": "export function drawFrame() { const position = 0; return position; }\nfunction helper() { return 1; }\n" },
  });
  await buildWorkspace(p);
  // Unscoped: repoJunk is gated to alsoMatched (documents the hint the user follows).
  const unscoped = federateAsk(p, undefined, "scrollbar overlay position", { limit: 8 });
  assert.ok(unscoped.scopes?.alsoMatched.some((m) => m.scope === "repoJunk"), "junk reported in alsoMatched");
  // Following the hint: --in repoJunk returns repoJunk's own (weak) hits.
  const scoped = federateAsk(p, undefined, "scrollbar overlay position", { limit: 8, in: "repoJunk" });
  assert.ok(scoped.hits.length > 0, "explicit --in on a gate-weak child must not return empty");
  assert.ok(scoped.hits.every((h) => h.scope!.startsWith("repoJunk")), "--in repoJunk stays in repoJunk");
  rmSync(p, { recursive: true, force: true });
});

for (const padN of [0, 200]) {
  test(`strength gate: body-only junk (\`position\`) gated out at ${padN ? "~200" : "~30"}-node scale`, async () => {
    const strongPad = padN ? { "pad.ts": pad(padN) } : {};
    const p = workspaceFx({
      repoStrong: { "m.ts": "export function scrollbarOverlay() { return computeThumb(); }\nfunction computeThumb() { return 1; }\n", ...strongPad },
      repoJunk: { "m.ts": "export function drawFrame() { const position = 0; return position; }\nfunction helper() { return 1; }\n", ...strongPad },
    });
    await buildWorkspace(p);
    const r = federateAsk(p, undefined, "scrollbar overlay position", { limit: 8 });
    const titles = r.hits.map((h) => h.title);
    assert.ok(titles.some((t) => t.startsWith("scrollbarOverlay")), "name-match child federates");
    assert.ok(!titles.some((t) => t.startsWith("drawFrame")), `body-only junk must NOT federate:\n${titles.join("\n")}`);
    assert.ok(r.hits.every((h) => h.scope!.startsWith("repoStrong")), "only the strong child federates");
    assert.deepEqual(r.scopes?.alsoMatched.map((m) => m.scope), ["repoJunk"], "junk reported in alsoMatched");
    rmSync(p, { recursive: true, force: true });
  });
}

test("strength gate: 3-child payment/gateway/refund — strong + mid federate, incidental-var junk gated out", async () => {
  const p = workspaceFx({
    repoStrong: { "m.ts": "export function paymentGatewayRefund() { return 1; }\n", "pad.ts": pad(25) },
    repoMid: { "m.ts": "export function refundPayment() { return 1; }\n", "pad.ts": pad(25) }, // partial name match
    repoJunk: { "m.ts": "export function renderList() { const gateway = 0; return gateway; }\n", "pad.ts": pad(25) },
  });
  await buildWorkspace(p);
  const r = federateAsk(p, undefined, "payment gateway refund", { limit: 8 });
  const scopes = new Set(r.hits.map((h) => h.scope!.split("/")[0]));
  assert.ok(scopes.has("repoStrong") && scopes.has("repoMid"), "genuine name matches federate");
  assert.ok(!scopes.has("repoJunk"), "incidental-var junk excluded from the ranking");
  assert.ok(r.scopes?.alsoMatched.some((m) => m.scope === "repoJunk"), "junk reported in alsoMatched");
  rmSync(p, { recursive: true, force: true });
});

test("strength gate: a legit COMMON-term (low-idf) name match is NOT overcorrected out", async () => {
  let cfg = "export function loadConfig() { return 1; }\n";
  for (let i = 0; i < 15; i++) cfg += `export function config${i}Reader() { return ${i}; }\n`; // "config" common → low idf
  const p = workspaceFx({
    repoConfig: { "m.ts": cfg, "pad.ts": pad(25) },
    repoOther: { "m.ts": "export function unrelatedThing() { return 0; }\n", "pad.ts": pad(25) },
  });
  await buildWorkspace(p);
  const r = federateAsk(p, undefined, "config loader", { limit: 8 });
  assert.ok(r.hits.some((h) => h.scope!.startsWith("repoConfig")), "real partial-relevance (low-idf name hit) must still federate");
  rmSync(p, { recursive: true, force: true });
});

for (const [kind, junkFiles] of [
  ["file basename gateway.ts", { "src/gateway.ts": "export function renderList() { return 0; }\n" }],
  ["dir segment gateway/", { "gateway/handler.ts": "export function renderList() { return 0; }\n" }],
] as const) {
  test(`strength gate: junk matching only a ${kind} (no symbol named for the term) is gated out`, async () => {
    const p = workspaceFx({
      repoStrong: { "m.ts": "export function paymentGatewayRefund() { return 1; }\n", "pad.ts": pad(25) },
      repoJunk: { ...junkFiles, "pad.ts": pad(25) },
    });
    await buildWorkspace(p);
    const r = federateAsk(p, undefined, "payment gateway refund", { limit: 8 });
    assert.ok(r.hits[0]?.title.startsWith("paymentGatewayRefund"), `strong repo's real hit must be #1, got: ${r.hits[0]?.title}`);
    assert.ok(!r.hits.some((h) => h.scope!.startsWith("repoJunk")), "coincidental path-name junk must NOT federate");
    assert.ok(r.scopes?.alsoMatched.some((m) => m.scope === "repoJunk"), "junk reported in alsoMatched");
    rmSync(p, { recursive: true, force: true });
  });
}

test("readWorkspace: rejects foreign/invalid json as not-a-workspace", () => {
  const p = mkdtempSync(join(tmpdir(), "ws-"));
  mkdirSync(contextDirFor(p), { recursive: true });
  writeFileSync(join(contextDirFor(p), "workspace.json"), "{}");
  assert.equal(readWorkspace(p), null);
  writeWorkspace(p, { version: 1, children: ["x", "a"] });
  assert.deepEqual(readWorkspace(p), { version: 1, children: ["a", "x"] });
  rmSync(p, { recursive: true, force: true });
});

test("workspace skeleton & MCP graft_file_api: routes by child path prefix and rejects escapes", async () => {
  const p = workspaceFx({
    repoA: {
      "src/a.ts": "export function alphaHandler(x: number): number { return x + 1; }\n",
      "lib, old/dup.ts": "export function libDup(): number { return 1; }\n",
      "pkg/dup.ts": "export function pkgDup(): number { return 2; }\n",
    },
    repoB: {
      "src/b.ts": "export function betaHandler(): number { return 2; }\n",
    },
    repoUnbuilt: {
      "src/u.ts": "export function unbuiltHandler(): number { return 3; }\n",
    },
  });
  const outside = mkdtempSync(join(tmpdir(), "ws-outside-"));
  writeFileSync(join(outside, "secret.ts"), "export function secret(): number { return 0; }\n");
  try {
    await buildWorkspace(p);
    rmSync(contextDirFor(join(p, "repoUnbuilt")), { recursive: true, force: true });

    // Direct federateSkeleton: exact path, unique basename inside child, Windows separators.
    const exact = federateSkeleton(p, undefined, "repoA/src/a.ts");
    assert.equal(exact.file, "repoA/src/a.ts");
    assert.equal(exact.entries.length, 1);
    assert.equal(exact.entries[0].name, "alphaHandler");

    const byBase = federateSkeleton(p, undefined, "repoA/a.ts");
    assert.equal(byBase.file, "repoA/src/a.ts");
    assert.equal(byBase.entries[0].name, "alphaHandler");

    const withBackslash = federateSkeleton(p, undefined, "repoB\\src\\b.ts");
    assert.equal(withBackslash.file, "repoB/src/b.ts");
    assert.equal(withBackslash.entries[0].name, "betaHandler");

    // Ambiguous basename within a child prefixes every candidate with `<child>/`.
    const ambig = federateSkeleton(p, undefined, "repoA/dup.ts");
    assert.equal(ambig.entries.length, 0);
    assert.equal(ambig.note, "ambiguous — matches: repoA/lib, old/dup.ts, repoA/pkg/dup.ts");

    // MCP graft_file_api routes through the workspace instead of failing with "no wiring graph".
    const mcpOk = await callTool(p, "graft_file_api", { file: "repoA/src/a.ts" });
    assert.equal(mcpOk.isError, false, mcpOk.text);
    assert.match(mcpOk.text, /graft skeleton — repoA\/src\/a\.ts/);
    assert.match(mcpOk.text, /alphaHandler/);

    const mcpAlias = await callTool(p, "graft_skeleton", { file: "repoB/b.ts" });
    assert.equal(mcpAlias.isError, false, mcpAlias.text);
    assert.match(mcpAlias.text, /graft skeleton — repoB\/src\/b\.ts/);
    assert.match(mcpAlias.text, /betaHandler/);

    const mcpUnbuilt = await callTool(p, "graft_file_api", { file: "repoUnbuilt/src/u.ts" });
    assert.equal(mcpUnbuilt.isError, true);
    assert.match(mcpUnbuilt.text, /no wiring graph/);

    const mcpNoRepo = await callTool(p, "graft_file_api", { file: "unknown/a.ts" });
    assert.equal(mcpNoRepo.isError, true);
    assert.match(mcpNoRepo.text, /no workspace repo "unknown".*repoA.*repoB/s);

    const mcpRepoOnly = await callTool(p, "graft_file_api", { file: "repoA" });
    assert.equal(mcpRepoOnly.isError, true);
    assert.match(mcpRepoOnly.text, /repository and file/);

    // Path traversal, cross-child escape, absolute paths and NUL bytes are rejected cleanly.
    for (const bad of [
      "../outside.ts",
      "repoA/../../outside.ts",
      "repoA/../repoB/src/b.ts",
      "repoA\\..\\repoB\\src\\b.ts",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "repoA/src/a.ts\0",
    ]) {
      assert.throws(() => federateSkeleton(p, undefined, bad), /refusing a path outside workspace/);
      const mcpBad = await callTool(p, "graft_file_api", { file: bad });
      assert.equal(mcpBad.isError, true, `expected MCP error for ${JSON.stringify(bad)}`);
      assert.match(mcpBad.text, /refusing a path outside workspace/);
    }

    // Symlink inside a child pointing outside the workspace is refused.
    const linkDir = join(p, "repoA", "escape-link");
    let linked = false;
    try {
      symlinkSync(outside, linkDir, "junction");
      linked = true;
    } catch {
      /* symlink creation restricted in this environment */
    }
    if (linked) {
      assert.throws(() => federateSkeleton(p, undefined, "repoA/escape-link/secret.ts"), /symlink/i);
      const mcpLink = await callTool(p, "graft_file_api", { file: "repoA/escape-link/secret.ts" });
      assert.equal(mcpLink.isError, true);
      assert.match(mcpLink.text, /symlink/i);
      assert.ok(!mcpLink.text.includes(p), "the refusal names the input path, not the workspace's location");
    }

    // CLI `skeleton` (plain + --json) routes by child path prefix and exits 1 on traversal/unknown repo.
    const cliText = runCli(["skeleton", "repoA/src/a.ts", p, "--no-refresh"]);
    assert.equal(cliText.status, 0, cliText.describe());
    assert.match(cliText.stdout, /graft skeleton — repoA\/src\/a\.ts/);
    assert.match(cliText.stdout, /alphaHandler/);

    const cliJson = runCli(["skeleton", "repoB/src/b.ts", p, "--json", "--no-refresh"]);
    assert.equal(cliJson.status, 0, cliJson.describe());
    const parsed = JSON.parse(cliJson.stdout) as { file: string; entries: Array<{ name: string }> };
    assert.equal(parsed.file, "repoB/src/b.ts");
    assert.deepEqual(parsed.entries.map((e) => e.name), ["betaHandler"]);

    const cliBad = runCli(["skeleton", "repoA/../repoB/src/b.ts", p, "--no-refresh"]);
    assert.equal(cliBad.status, 1);
    assert.match(cliBad.stderr, /refusing a path outside workspace/);

    const cliUnknown = runCli(["skeleton", "nope/a.ts", p, "--no-refresh"]);
    assert.equal(cliUnknown.status, 1);
    assert.match(cliUnknown.stderr, /no workspace repo "nope"/);

    // A child folder that is itself a link, here to a built repository outside the workspace, is refused.
    const movedB = join(outside, "repoB");
    renameSync(join(p, "repoB"), movedB);
    let childLinked = false;
    try {
      symlinkSync(movedB, join(p, "repoB"), "junction");
      childLinked = true;
    } catch {
      /* symlink creation restricted in this environment */
    }
    if (childLinked) {
      assert.throws(() => federateSkeleton(p, undefined, "repoB/src/b.ts"), /symlink/i);
      // The MCP tool refuses the workspace by name, rather than answering from the parent's own (absent)
      // graph, and reads nothing behind the link.
      const mcpChildLink = await callTool(p, "graft_file_api", { file: "repoB/src/b.ts" });
      assert.equal(mcpChildLink.isError, true);
      assert.match(mcpChildLink.text, /refusing to follow a symlink: repoB/);
      assert.ok(!mcpChildLink.text.includes(p), "the refusal names the child, not the workspace's location");
      assert.doesNotMatch(mcpChildLink.text, /no wiring graph/);
      assert.doesNotMatch(mcpChildLink.text, /betaHandler/);
      // The CLI refuses it the same way, never falling back to the folder's own graph.
      for (const args of [["skeleton", "repoB/src/b.ts", p, "--no-refresh"], ["skeleton", "repoB/src/b.ts", p], ["check", p]]) {
        const cliChildLink = runCli(args);
        assert.equal(cliChildLink.status, 1, cliChildLink.describe());
        assert.match(cliChildLink.stderr, /refusing to follow a symlink: repoB/);
        assert.ok(!cliChildLink.stderr.includes(p), "the refusal names the child, not the workspace's location");
        assert.doesNotMatch(cliChildLink.stdout + cliChildLink.stderr, /no wiring graph|betaHandler/);
      }
    }
  } finally {
    rmSync(p, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
