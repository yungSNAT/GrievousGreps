/**
 * Tests for Go extraction in the Tier-1 code graph. Builds a small Go module in a
 * temp dir and asserts the emitted nodes (funcs, methods, structs, interfaces, type
 * aliases) and edges (calls, intra-module imports) match the AST walk in extract.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { buildGraph } from "../src/graph/build.js";
import { readGraph, wiringPath } from "../src/graph/write.js";
import { writeBuildConfig } from "../src/util/state.js";
import type { GraphV1, NodeV1 } from "../src/graph/types.js";

const MAIN_GO = `package main

import (
\t"fmt"
\t"mymod/pkg/util"
)

type ID int

type User struct {
\tName string
}

type Reader interface {
\tRead() error
}

func Foo() {
\tfmt.Println("hi")
\tutil.Helper()
}

func bar() {}

func (u *User) Save() error {
\tFoo()
\tu.name()
\treturn nil
}

func (u User) name() string { return u.Name }
`;

const UTIL_GO = `package util

func Helper() {}
`;

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-"));
  writeFileSync(join(dir, "go.mod"), "module mymod\n\ngo 1.21\n");
  writeFileSync(join(dir, "main.go"), MAIN_GO);
  mkdirSync(join(dir, "pkg", "util"), { recursive: true });
  writeFileSync(join(dir, "pkg", "util", "util.go"), UTIL_GO);
  return dir;
}

function nodeById(graph: GraphV1, id: string): NodeV1 | undefined {
  return graph.nodes.find((n) => n.id === id);
}

test("Go extraction: funcs, methods, structs, interfaces, type aliases", async () => {
  const dir = makeFixture();
  try {
    const result = await buildGraph(dir); // $0, Tier-1 only
    assert.ok(result.languages.includes("go"), "languages should include go");

    const graph = readGraph(wiringPath(join(dir, "graft")));
    assert.ok(graph, "wiring graph should be written");

    // functions — exported by leading-uppercase
    const foo = nodeById(graph!, "main.go#Foo");
    assert.equal(foo?.kind, "function");
    assert.equal(foo?.exported, true);
    assert.equal(nodeById(graph!, "main.go#bar")?.exported, false);

    // methods — receiver-qualified name, file-scope, exported by method name
    const save = nodeById(graph!, "main.go#User.Save");
    assert.equal(save?.kind, "method");
    assert.equal(save?.exported, true);
    const name = nodeById(graph!, "main.go#User.name");
    assert.equal(name?.kind, "method");
    assert.equal(name?.exported, false);

    // named types
    assert.equal(nodeById(graph!, "main.go#User")?.kind, "struct");
    assert.equal(nodeById(graph!, "main.go#Reader")?.kind, "interface");
    assert.equal(nodeById(graph!, "main.go#ID")?.kind, "type");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: call and import edges", async () => {
  const dir = makeFixture();
  try {
    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    // same-file plain call resolves: Save() → Foo()
    const call = graph.edges.find(
      (e) => e.relation === "calls" && e.source === "main.go#User.Save" && e.target === "main.go#Foo",
    );
    assert.ok(call, "Save should have a resolved calls edge to Foo");

    // member call `u.name()` resolves to the receiver method by its bare name
    const memberCall = graph.edges.find(
      (e) =>
        e.relation === "calls" && e.source === "main.go#User.Save" && e.target === "main.go#User.name",
    );
    assert.ok(memberCall, "Save should have a resolved calls edge to User.name");

    // intra-module import resolves to the target package's file node
    const internal = graph.edges.find(
      (e) => e.relation === "imports" && e.source === "main.go" && e.target === "pkg/util/util.go",
    );
    assert.ok(internal, "mymod/pkg/util should resolve to pkg/util/util.go");

    // stdlib import stays an unresolved package string
    const external = graph.edges.find(
      (e) => e.relation === "imports" && e.source === "main.go" && e.target === "fmt",
    );
    assert.ok(external, "fmt should remain an external package string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: go.mod in a subdirectory resolves intra-module imports", async () => {
  // Monorepo shape: the module lives under backend/, not the repo root.
  const dir = mkdtempSync(join(tmpdir(), "graft-go-sub-"));
  try {
    mkdirSync(join(dir, "backend", "store"), { recursive: true });
    writeFileSync(join(dir, "backend", "go.mod"), "module example.com/app\n\ngo 1.21\n");
    writeFileSync(
      join(dir, "backend", "main.go"),
      `package main\n\nimport (\n\t"fmt"\n\t"example.com/app/store"\n)\n\nfunc main() {\n\tfmt.Println(store.New())\n}\n`,
    );
    writeFileSync(join(dir, "backend", "store", "store.go"), "package store\n\nfunc New() int { return 0 }\n");

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    // `example.com/app/store` → backend/store (module dir `backend` + subpath `store`)
    const internal = graph.edges.find(
      (e) =>
        e.relation === "imports" &&
        e.source === "backend/main.go" &&
        e.target === "backend/store/store.go",
    );
    assert.ok(internal, "subdir-module import should resolve to backend/store/store.go");

    // stdlib still stays external
    assert.ok(
      graph.edges.some(
        (e) => e.relation === "imports" && e.source === "backend/main.go" && e.target === "fmt",
      ),
      "fmt should remain an external package string",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A5: a go.mod under a persisted --include-dir override is found, so imports inside it resolve internally", async () => {
  // build/ is in SKIP_DIRS by default — readGoModules must honor the same
  // persisted include-dir override source-files.ts already reads, or a
  // go.mod living under an included dir is missed while its .go files (which
  // DO go through source-files.ts) are indexed just fine.
  const dir = mkdtempSync(join(tmpdir(), "graft-go-include-dir-"));
  try {
    mkdirSync(join(dir, "build", "store"), { recursive: true });
    writeFileSync(join(dir, "build", "go.mod"), "module example.com/app\n\ngo 1.21\n");
    writeFileSync(
      join(dir, "build", "main.go"),
      `package main\n\nimport (\n\t"fmt"\n\t"example.com/app/store"\n)\n\nfunc main() {\n\tfmt.Println(store.New())\n}\n`,
    );
    writeFileSync(join(dir, "build", "store", "store.go"), "package store\n\nfunc New() int { return 0 }\n");
    writeBuildConfig(dir, { includeDirs: ["build"] });

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    // Sanity: the .go files under build/ are indexed at all (source-files.ts
    // already reads the persisted include list correctly).
    assert.ok(graph.nodes.some((n) => n.id === "build/main.go#main"), "build/main.go should be indexed");

    const internal = graph.edges.find(
      (e) => e.relation === "imports" && e.source === "build/main.go" && e.target === "build/store/store.go",
    );
    assert.ok(internal, "example.com/app/store should resolve internally once build/go.mod is found");

    const external = graph.edges.find(
      (e) => e.relation === "imports" && e.source === "build/main.go" && e.target === "example.com/app/store",
    );
    assert.ok(!external, "must not be left as an unresolved external package string once the module is found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: a call through an interface-typed struct field resolves to the interface method (#618)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-iface-"));
  try {
    writeFileSync(join(dir, "go.mod"), "module example.test/interface-repro\n\ngo 1.23\n");
    writeFileSync(
      join(dir, "client.go"),
      "package example\n\ntype Client struct{}\nfunc (*Client) Containers() []int { return nil }\nfunc (*Client) ImageContainers(string) []int { return nil }\n",
    );
    writeFileSync(
      join(dir, "worker.go"),
      "package example\n\ntype API interface {\n\tContainers() []int\n\tImageContainers(string) []int\n}\ntype Worker struct { api API }\nfunc (w Worker) Inventory() []int { return w.api.Containers() }\nfunc (w Worker) Recheck(name string) []int { return w.api.ImageContainers(name) }\n",
    );
    writeFileSync(
      join(dir, "fake_test.go"),
      "package example\n\ntype Fake struct{}\nfunc (*Fake) Containers() []int { return nil }\nfunc (*Fake) ImageContainers(string) []int { return nil }\n",
    );

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    const spec = nodeById(graph, "worker.go#API.Containers");
    assert.equal(spec?.kind, "method");
    assert.equal(spec?.owner, "API");
    assert.equal(spec?.exported, true);

    const calls = (source: string) =>
      graph.edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => e.target);
    assert.deepEqual(calls("worker.go#Worker.Inventory"), ["worker.go#API.Containers"]);
    assert.deepEqual(calls("worker.go#Worker.Recheck"), ["worker.go#API.ImageContainers"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: an inline interface type mints no method nodes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-inline-iface-"));
  try {
    writeFileSync(join(dir, "go.mod"), "module mymod\n\ngo 1.21\n");
    writeFileSync(
      join(dir, "main.go"),
      "package main\n\ntype Holder struct { r interface{ Read() error } }\n\nfunc Use(r interface{ Close() error }) {}\n",
    );

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    assert.deepEqual(
      graph.nodes.filter((n) => n.kind === "method").map((n) => n.id),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: a bare call resolves inside its own package only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-bare-"));
  try {
    writeFileSync(join(dir, "go.mod"), "module example.com/app\n\ngo 1.22\n");
    for (const sub of ["server", "worker", "mathx"]) mkdirSync(join(dir, sub));
    writeFileSync(join(dir, "server", "server.go"), "package server\n\nfunc Start() {\n\tc := newClient()\n\t_ = c\n}\n");
    writeFileSync(
      join(dir, "server", "client.go"),
      "package server\n\ntype client struct{}\n\nfunc newClient() *client { return &client{} }\n",
    );
    writeFileSync(
      join(dir, "worker", "worker.go"),
      "package worker\n\ntype client struct{}\n\nfunc newClient() *client { return &client{} }\n\nfunc Run(items []int) int {\n\tm := 0\n\tfor _, it := range items {\n\t\tm = max(m, it)\n\t}\n\t_ = newClient()\n\treturn m\n}\n",
    );
    writeFileSync(
      join(dir, "mathx", "mathx.go"),
      "package mathx\n\nfunc max(a, b int) int {\n\tif a > b {\n\t\treturn a\n\t}\n\treturn b\n}\n\nfunc Clamp(v int) int { return max(v, 0) }\n",
    );

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    const calls = (source: string) =>
      graph.edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => e.target);
    assert.deepEqual(calls("server/server.go#Start"), ["server/client.go#newClient"]);
    assert.deepEqual(calls("worker/worker.go#Run"), ["worker/worker.go#newClient"]);
    assert.deepEqual(calls("mathx/mathx.go#Clamp"), ["mathx/mathx.go#max"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: a package-qualified call resolves into the imported package's directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-pkg-call-"));
  try {
    mkdirSync(join(dir, "pkg", "util"), { recursive: true });
    mkdirSync(join(dir, "pkg", "other"), { recursive: true });
    writeFileSync(join(dir, "go.mod"), "module example.com/app\n\ngo 1.22\n");
    writeFileSync(
      join(dir, "main.go"),
      'package main\n\nimport (\n\t"fmt"\n\t"example.com/app/pkg/util"\n)\n\nfunc run() {\n\tfmt.Println(util.Helper())\n}\n',
    );
    writeFileSync(
      join(dir, "alt.go"),
      'package main\n\nimport ut "example.com/app/pkg/util"\n\nfunc alt() string { return ut.Format() }\n',
    );
    writeFileSync(join(dir, "pkg", "util", "helper.go"), 'package util\n\nfunc Helper() string { return "hi" }\n');
    writeFileSync(join(dir, "pkg", "util", "format.go"), 'package util\n\nfunc Format() string { return "" }\n');
    writeFileSync(join(dir, "pkg", "other", "other.go"), "package other\n\nfunc Helper() {}\nfunc Format() {}\n");

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    const calls = (source: string) =>
      graph.edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => e.target);
    assert.deepEqual(calls("main.go#run"), ["pkg/util/helper.go#Helper"]);
    assert.deepEqual(calls("alt.go#alt"), ["pkg/util/format.go#Format"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Go extraction: a local that shadows an import name is not the package", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-pkg-shadow-"));
  try {
    mkdirSync(join(dir, "config"));
    writeFileSync(join(dir, "go.mod"), "module example.com/app\n\ngo 1.22\n");
    writeFileSync(
      join(dir, "config", "config.go"),
      'package config\n\nfunc Get(k string) string { return k }\nfunc Load() (string, error) { return "", nil }\n',
    );
    writeFileSync(
      join(dir, "main.go"),
      'package main\n\nimport "example.com/app/config"\n\n' +
        'func short() { config := load(); config.Get("x") }\n' +
        'func param(config cfg) { config.Get("x") }\n' +
        'func variable() { var config = load(); config.Get("x") }\n' +
        'func ranged(cs []cfg) { for _, config := range cs { config.Get("x") } }\n' +
        'func rebound() { config, _ := config.Load(); config.Get("x") }\n' +
        'func direct() { config.Get("x") }\n',
    );

    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;

    const calls = (source: string) =>
      graph.edges
        .filter((e) => e.relation === "calls" && e.source === source && e.target.startsWith("config/"))
        .map((e) => e.target);
    for (const fn of ["short", "param", "variable", "ranged"]) assert.deepEqual(calls(`main.go#${fn}`), [], fn);
    assert.deepEqual(calls("main.go#rebound"), ["config/config.go#Load"]);
    assert.deepEqual(calls("main.go#direct"), ["config/config.go#Get"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Builds the graph of a temporary Go module `example.com/app` from its files, keyed by path, and deletes the module.
async function goModuleGraph(files: Record<string, string>): Promise<GraphV1> {
  const dir = mkdtempSync(join(tmpdir(), "graft-go-module-"));
  try {
    writeFileSync(join(dir, "go.mod"), "module example.com/app\n\ngo 1.22\n");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    await buildGraph(dir);
    return readGraph(wiringPath(join(dir, "graft")))!;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Go extraction: a receiver typed by a parameter or a function's result resolves its method", async () => {
  const graph = await goModuleGraph({
    "log/logger.go":
      "package log\n\n" +
        "type Logger struct{ level int }\n" +
        "type Entry struct{ logger *Logger }\n\n" +
        "var std = New()\n\n" +
        "func New() *Logger { return &Logger{} }\n" +
        "func NewEntry(l *Logger) *Entry { return &Entry{logger: l} }\n" +
        "func Load() (*Logger, error) { return New(), nil }\n" +
        "func Pair() (*Entry, *Logger) { return nil, nil }\n" +
        "func (l *Logger) SetLevel(v int) { l.level = v }\n" +
        "func (e *Entry) SetLevel(v int) {}\n" +
        "func SetLevel(v int) { std.SetLevel(v) }\n",
    "main.go":
      'package main\n\nimport "example.com/app/log"\n\n' +
        "func run(f func(*log.Logger)) {}\n" +
        "func fromCtor() { l := log.New(); l.SetLevel(1) }\n" +
        "func fromParam(l *log.Logger) { l.SetLevel(1) }\n" +
        "func fromLiteral() { run(func(l *log.Logger) { l.SetLevel(1) }) }\n" +
        "func fromEntry() { e := log.NewEntry(nil); e.SetLevel(1) }\n" +
        "func fromPair() { l, _ := log.Load(); l.SetLevel(1) }\n" +
        "func fromSecond() { _, l := log.Pair(); l.SetLevel(1) }\n",
  });

  const setLevel = (source: string) =>
    graph.edges
      .filter((e) => e.relation === "calls" && e.source === source && e.target.endsWith("SetLevel"))
      .map((e) => e.target);
  assert.deepEqual(setLevel("log/logger.go#SetLevel"), ["log/logger.go#Logger.SetLevel"]);
  for (const fn of ["fromCtor", "fromParam", "fromLiteral", "fromPair"]) {
    assert.deepEqual(setLevel(`main.go#${fn}`), ["log/logger.go#Logger.SetLevel"], fn);
  }
  assert.deepEqual(setLevel("main.go#fromEntry"), ["log/logger.go#Entry.SetLevel"]);
  // Only a function's first result is read, so the second value stays untyped rather than guessed.
  assert.deepEqual(setLevel("main.go#fromSecond"), []);
});

test("Go extraction: a receiver's type names its package, and a guess is dropped rather than taken", async () => {
  const graph = await goModuleGraph({
    "log/logger.go":
      "package log\n\n" +
        "type Logger struct{}\n" +
        "type Entry struct{}\n\n" +
        "func New() *Logger { return &Logger{} }\n" +
        "func NewEntry() *Logger { return New() }\n" +
        "func (l *Logger) SetLevel(v int) {}\n" +
        "func (e *Entry) SetLevel(v int) {}\n",
    "config/config.go":
      "package config\n\ntype Config struct{}\n\nfunc Load() (*Config, error) { return nil, nil }\nfunc (c *Config) Get(k string) string { return k }\n",
    "helpers.ts": "export function New() {}\n",
    "main.go":
      'package main\n\nimport (\n\t"example.com/app/config"\n\t"example.com/app/log"\n)\n\n' +
        "type Logger struct{}\n\n" +
        "func (l *Logger) SetLevel(v int) {}\n" +
        "func New() *Logger { return &Logger{} }\n" +
        "func run(f func(*log.Logger)) {}\n" +
        "func runEntry(f func(*log.Entry)) {}\n" +
        "func importedType(l *log.Logger) { l.SetLevel(1) }\n" +
        "func shadowedNew() { New := func() *log.Entry { return nil }; x := New(); x.SetLevel(1) }\n" +
        "func funcTypeParam(l *Logger) { var cb func(l *log.Entry); _ = cb; l.SetLevel(1) }\n" +
        "func declaredResult() { x := log.NewEntry(); x.SetLevel(1) }\n" +
        'func rebound() { config, _ := config.Load(); config.Get("x") }\n' +
        "func twoLiterals() { run(func(l *log.Logger) { l.SetLevel(1) }); runEntry(func(l *log.Entry) { l.SetLevel(1) }) }\n" +
        "func twoBlocks(ok bool) { if ok { l := &log.Logger{}; l.SetLevel(1) } else { l := &log.Entry{}; l.SetLevel(1) } }\n" +
        "func literalOnly(l *Logger) { run(func(l *log.Logger) {}); l.SetLevel(1) }\n" +
        'func shadowAfter() { x, _ := config.Load(); config := 1; _ = config; x.Get("k") }\n' +
        "func viaVar() { var x = log.New(); x.SetLevel(1) }\n" +
        "func pair() { a, b := log.New(), New(); a.SetLevel(1); b.SetLevel(2) }\n" +
        "func sameFolderNew() { x := New(); x.SetLevel(1) }\n",
  });

  const calls = (fn: string, suffix: string) =>
    graph.edges
      .filter((e) => e.relation === "calls" && e.source === `main.go#${fn}` && e.target.endsWith(suffix))
      .map((e) => e.target)
      .sort();
  const imported = "log/logger.go#Logger.SetLevel";
  const local = "main.go#Logger.SetLevel";
  // S1: another package's type is looked for in that package, never in the caller's same-named type.
  assert.deepEqual(calls("importedType", "SetLevel"), [imported]);
  // S2: a local function value hides the package's New, so x's type is unknown.
  assert.deepEqual(calls("shadowedNew", "SetLevel"), []);
  // S3: a function type's parameter is no variable, so l keeps its own type.
  assert.deepEqual(calls("funcTypeParam", "SetLevel"), [local]);
  // S4: the declared result decides, not the NewX name.
  assert.deepEqual(calls("declaredResult", "SetLevel"), [imported]);
  // S5: config is the package where Load is called, and holds Load's result afterwards.
  assert.deepEqual(calls("rebound", ""), ["config/config.go#Config.Get", "config/config.go#Load"]);
  // H1: one name, 2 types in one scope (blocks share their function's): neither is guessed.
  assert.deepEqual(calls("twoBlocks", "SetLevel"), []);
  // Each func literal is a scope of its own: its parameters type only its own body.
  assert.deepEqual(calls("twoLiterals", "SetLevel"), ["log/logger.go#Entry.SetLevel", imported]);
  assert.deepEqual(calls("literalOnly", "SetLevel"), [local]);
  // A local declared after the call does not hide the package the call names.
  assert.deepEqual(calls("shadowAfter", "Get"), ["config/config.go#Config.Get"]);
  assert.deepEqual(calls("viaVar", "SetLevel"), [imported]);
  assert.deepEqual(calls("pair", "SetLevel"), [imported, local]);
  // S6: a TypeScript New in the same folder does not make Go's ambiguous.
  assert.deepEqual(calls("sameFolderNew", "SetLevel"), [local]);
});

test("Go extraction: a function's result of another package's type, and test files, reach the right method", async () => {
  const graph = await goModuleGraph({
    "log/logger.go": "package log\n\ntype Logger struct{}\n\nfunc New() *Logger { return &Logger{} }\nfunc (l *Logger) SetLevel(v int) {}\n",
    "log/logger_test.go": "package log\n\nfunc (l *Logger) Check() {}\nfunc TestOwn() { l := New(); l.SetLevel(1); l.Check() }\n",
    "logtest/null.go":
      'package logtest\n\nimport (\n\t"bytes"\n\tlg "example.com/app/log"\n)\n\n' +
        "func NewNullLogger() (*lg.Logger, int) { return nil, 0 }\n" +
        "func NewBuffer() *bytes.Buffer { return nil }\n",
    "main.go":
      'package main\n\nimport "example.com/app/logtest"\n\n' +
        "func qualified() { l, _ := logtest.NewNullLogger(); l.SetLevel(1) }\n" +
        "func outside() { b := logtest.NewBuffer(); b.SetLevel(1) }\n",
    "main_test.go":
      'package main\n\nimport (\n\t"example.com/app/log"\n\t"example.com/app/logtest"\n)\n\n' +
        "func TestLevel() { l, _ := logtest.NewNullLogger(); l.SetLevel(1); l.Check() }\n" +
        "func TestParam(l *log.Logger) { l.Check() }\n",
  });

  const calls = (source: string) =>
    graph.edges.filter((e) => e.relation === "calls" && e.source === source && e.target.includes("Logger.")).map((e) => e.target).sort();
  // The result's type is read through the returning file's imports, alias included.
  assert.deepEqual(calls("main.go#qualified"), ["log/logger.go#Logger.SetLevel"]);
  // A type from outside the module names no method here.
  assert.deepEqual(calls("main.go#outside"), []);
  // A test file reaches a method in another package's ordinary files, never in its test files.
  assert.deepEqual(calls("main_test.go#TestLevel"), ["log/logger.go#Logger.SetLevel"]);
  assert.deepEqual(calls("main_test.go#TestParam"), []);
  // A test file in the method's own folder reaches both its ordinary files and its test files.
  assert.deepEqual(calls("log/logger_test.go#TestOwn"), ["log/logger.go#Logger.SetLevel", "log/logger_test.go#Logger.Check"]);
});

test("Go extraction: a func literal's local does not type a captured variable it does not yet shadow", async () => {
  const graph = await goModuleGraph({
    "main.go":
      "package main\n\n" +
        "type A struct{}\ntype B struct{}\n\n" +
        "func (a *A) M() {}\nfunc (b *B) M() {}\nfunc (b *B) N() {}\n" +
        "func NewB() *B { return &B{} }\n" +
        "func run(cb func()) {}\n" +
        "func before(l *A) { run(func() { l.M(); l := &B{}; l.N() }) }\n" +
        "func outside(l *A, debug bool) { run(func() { if debug { l := NewB(); l.N() }; l.M() }) }\n",
  });

  const calls = (fn: string) =>
    graph.edges.filter((e) => e.relation === "calls" && e.source === `main.go#${fn}` && e.target === "main.go#B.M");
  // The call before the declaration, or outside its block, is the captured *A's: never B.M.
  assert.deepEqual(calls("before"), []);
  assert.deepEqual(calls("outside"), []);
});

test("Go extraction: a func literal's parameter or local named like the method's receiver hides the receiver", async () => {
  const graph = await goModuleGraph({
    "main.go":
      "package main\n\n" +
        "type Logger struct{}\ntype Entry struct{}\n\n" +
        "func (l *Logger) SetLevel(v int) {}\nfunc (e *Entry) SetLevel(v int) {}\n" +
        "func run(f func(*Entry)) {}\n" +
        "func runAll(f func([]Entry)) {}\n" +
        "func runIface(f func(interface{ SetLevel(int) })) {}\n" +
        "func (l *Logger) Param() { run(func(l *Entry) { l.SetLevel(1) }) }\n" +
        "func (l *Logger) Local() { run(func(*Entry) { l := &Entry{}; l.SetLevel(1) }) }\n" +
        "func (l *Logger) Untyped() { runAll(func(l []Entry) { l.SetLevel(1) }) }\n" +
        "func (l *Logger) Iface() { runIface(func(l interface{ SetLevel(int) }) { l.SetLevel(1) }) }\n" +
        "func (l *Logger) Ranged(xs []*Entry) { run(func(*Entry) { for _, l := range xs { l.SetLevel(1) } }) }\n" +
        "func (l *Logger) Received(ch chan *Entry) { run(func(*Entry) { l := <-ch; l.SetLevel(1) }) }\n" +
        "func (l *Logger) AfterBlock(xs []*Entry) { run(func(*Entry) { for _, l := range xs { _ = l }; l.SetLevel(1) }) }\n" +
        "func (l *Logger) Reused() { run(func(l *Entry) { l, ok := l, true; _ = ok; l.SetLevel(1) }) }\n" +
        "func (l *Logger) Nested(ch chan *Logger) { run(func(l *Entry) { if true { l, ok := <-ch, true; _ = ok; l.SetLevel(1) } }) }\n" +
        "func (l *Logger) Captured() { run(func(*Entry) { l.SetLevel(1) }) }\n" +
        "func (l *Logger) Later(ls []*Logger) { run(func(*Entry) { for _, e := range ls { e.SetLevel(1) } }); e := &Entry{}; _ = e }\n" +
        "func (l *Logger) Shadowed() { run(func(*Entry) { l.SetLevel(1); l := &Entry{}; l.SetLevel(2) }) }\n" +
        "func (l *Logger) Cased() { run(func(*Entry) { switch { case true: var l *Entry; l.SetLevel(1) }; l.SetLevel(2) }) }\n" +
        "func (l *Logger) Selected(ch chan *Entry) { run(func(*Entry) { select { case l := <-ch: l.SetLevel(1) }; l.SetLevel(2) }) }\n" +
        "func (l *Logger) Switched(x any) { run(func(*Entry) { switch l := x.(type) { default: _ = l }; l.SetLevel(1) }) }\n" +
        "func (l *Logger) Inner() { run(func(l *Entry) { run(func(*Entry) { l.SetLevel(1) }) }) }\n" +
        "func (l *Logger) IfBody() { run(func(*Entry) { if l := &Entry{}; true { l := &Logger{}; l.SetLevel(1) } }) }\n" +
        "func (l *Logger) ElseIf() { run(func(*Entry) { if l := &Entry{}; false { _ = l } else if l := &Logger{}; true { l.SetLevel(1) } }) }\n" +
        "func (l *Logger) TwoVars() { run(func(*Entry) { var a, l *Entry; _ = a; l.SetLevel(1) }) }\n" +
        "func (l *Logger) Any() any { return nil }\n" +
        "func (l *Logger) Guard() { run(func(*Entry) { switch l := l.Any().(type) { default: _ = l } }) }\n" +
        "func (l *Logger) InClause(x any) { run(func(*Entry) { switch l := x.(type) { default: l.SetLevel(1) } }) }\n",
  });

  const calls = (fn: string) =>
    graph.edges.filter((e) => e.relation === "calls" && e.source === `main.go#Logger.${fn}` && e.target.endsWith("SetLevel")).map((e) => e.target).sort();
  assert.deepEqual(
    Object.fromEntries(["Param", "Local", "Untyped", "Iface", "Ranged", "Received", "AfterBlock", "Reused", "Nested", "Captured", "Later", "Shadowed", "Cased", "Selected", "Switched", "Inner", "IfBody", "ElseIf", "TwoVars", "InClause"].map((fn) => [fn, calls(fn)])),
    {
      Param: ["main.go#Entry.SetLevel"],
      // A local takes the type it is given from its declaration to the end of its block.
      Local: ["main.go#Entry.SetLevel"],
      // A name declared with no type read gets none, rather than the receiver's.
      Untyped: [],
      Iface: [],
      Ranged: [],
      Received: [],
      // The range's l is gone after its block, so the receiver is back.
      AfterBlock: ["main.go#Logger.SetLevel"],
      // A `:=` that names the literal's own parameter again reuses it.
      Reused: ["main.go#Entry.SetLevel"],
      // In a nested block the same `:=` declares a new variable, of a type not read here.
      Nested: [],
      Captured: ["main.go#Logger.SetLevel"],
      // The function's own e, declared after the literal, never types the range's e inside it.
      Later: [],
      // Before the literal's l is declared the receiver is in scope; after it, the local is.
      Shadowed: ["main.go#Entry.SetLevel", "main.go#Logger.SetLevel"],
      // A case clause's local, a select case's received value and a type switch's alias end with their clause or switch.
      Cased: ["main.go#Entry.SetLevel", "main.go#Logger.SetLevel"],
      Selected: ["main.go#Logger.SetLevel"],
      Switched: ["main.go#Logger.SetLevel"],
      // An inner literal sees the enclosing literal's parameter.
      Inner: ["main.go#Entry.SetLevel"],
      // An if, for or switch header is its own block, so a := in the body or an else if declares a new variable.
      IfBody: ["main.go#Logger.SetLevel"],
      ElseIf: ["main.go#Logger.SetLevel"],
      // `var a, l *Entry` types both names.
      TwoVars: ["main.go#Entry.SetLevel"],
      // Inside its clauses the alias hides the receiver.
      InClause: [],
    },
  );
  // A type switch's alias is in scope in its clauses, not in its guard.
  assert.deepEqual(graph.edges.filter((e) => e.relation === "calls" && e.source === "main.go#Logger.Guard" && e.target.endsWith("Any")).map((e) => e.target), ["main.go#Logger.Any"]);
});

test("Go extraction: a type parameter names no type, though the package declares one of that name", async () => {
  const graph = await goModuleGraph({
    "main.go":
      "package main\n\n" +
        "type Mer interface{ M() }\n" +
        "type T struct{}\ntype B struct{}\n" +
        "type Box[T Mer] struct{ v T }\n\n" +
        "func (t *T) M() {}\nfunc (b *B) M() {}\n" +
        "func Wrap[T any](v T) T { return v }\n" +
        "func result(b *B) { x := Wrap(b); x.M() }\n" +
        "func Each[T Mer](v T) { v.M() }\n" +
        "func (b *Box[T]) Call(v T) { v.M() }\n" +
        "func (b *Box[U]) Use(t *T) { t.M() }\n" +
        "func plain(t *T) { t.M() }\n" +
        "type Concrete = T\n" +
        "func Shadow[T any]() { { type T = Concrete; var x T; x.M() } }\n" +
        "func InCase[T any](v any) { switch v.(type) { case int: type T = Concrete; var x T; x.M() } }\n",
  });

  const reachesT = (source: string) =>
    graph.edges.filter((e) => e.relation === "calls" && e.source === `main.go#${source}` && e.target === "main.go#T.M").length;
  // The generic method is in the graph, so its count says something.
  assert.ok(graph.nodes.some((n) => n.id === "main.go#Call"));
  assert.deepEqual(
    Object.fromEntries(["result", "Each", "Call", "Use", "plain", "Shadow", "InCase"].map((fn) => [fn, reachesT(fn)])),
    // A type parameter hides the package's T; another declaration's parameter, or a block's own type, does not.
    { result: 0, Each: 0, Call: 0, Use: 1, plain: 1, Shadow: 1, InCase: 1 },
  );
});

test("Go extraction: an import without an alias is named by its package clause, not its path", async () => {
  const graph = await goModuleGraph({
    "util/log/log.go":
      "package logger\n\ntype Logger struct{}\n\nfunc New() *Logger { return &Logger{} }\nfunc (l *Logger) Info() {}\n",
    "good/log/gen.go": "//go:build ignore\n\npackage main\n\nfunc main() {}\n",
    "good/log/log.go": "package log\n\nfunc Flush() {}\n",
    "wrap/wrap.go":
      'package wrap\n\nimport (\n\t"example.com/app/util/log"\n\t"github.com/x/golog"\n)\n\n' +
        "var _ = logger.New\n\nfunc Make() *log.Logger { return nil }\n",
    "main.go":
      'package main\n\nimport (\n\t"example.com/app/util/log"\n\t"example.com/app/wrap"\n\t"github.com/x/golog"\n)\n\n' +
        "var _ = logger.New\n\n" +
        "func viaType(l *log.Logger) { l.Info() }\n" +
        "func viaCall() { log.New() }\n" +
        "func viaResult() { l := log.New(); l.Info() }\n" +
        "func viaOtherFile() { w := wrap.Make(); w.Info() }\n",
    "alias.go": 'package main\n\nimport lg "example.com/app/util/log"\n\nfunc viaAlias() { l := lg.New(); l.Info() }\n',
    "good.go": 'package main\n\nimport "example.com/app/good/log"\n\nfunc viaGenerator() { log.Flush() }\n',
    "rev/log/a.go": "package logger\n\nfunc Flush() {}\n",
    "rev/log/gen.go": "//go:build ignore\n\npackage log\n\nfunc main() {}\n",
    "rev.go":
      'package main\n\nimport (\n\t"example.com/app/rev/log"\n\t"github.com/x/golog"\n)\n\n' +
        "var _ = logger.Flush\n\nfunc viaReversed() { log.Flush() }\n",
    "or/log/a.go": "//go:build ignore || linux\n\npackage logger\n\nfunc Flush() {}\n",
    "legacy/log/a.go": "// +build ignore linux\n\npackage logger\n\nfunc Flush() {}\n",
    "or.go":
      'package main\n\nimport (\n\t"example.com/app/or/log"\n\t"github.com/x/golog"\n)\n\n' +
        "var _ = logger.Flush\n\nfunc viaOrBuilt() { log.Flush() }\n",
    "legacy.go":
      'package main\n\nimport (\n\t"example.com/app/legacy/log"\n\t"github.com/x/golog"\n)\n\n' +
        "var _ = logger.Flush\n\nfunc viaLegacyBuilt() { log.Flush() }\n",
  });

  const calls = (fn: string) =>
    graph.edges
      .filter((e) => e.relation === "calls" && e.source.endsWith(`.go#${fn}`) && /^(util|good|rev|or|legacy)\//.test(e.target))
      .map((e) => e.target)
      .sort();
  assert.deepEqual(
    Object.fromEntries(["viaType", "viaCall", "viaResult", "viaOtherFile", "viaAlias", "viaGenerator", "viaReversed", "viaOrBuilt", "viaLegacyBuilt"].map((fn) => [fn, calls(fn)])),
    {
      // `log` names github.com/x/golog's package here, as util/log's package is logger.
      viaType: [],
      viaCall: [],
      viaResult: [],
      viaOtherFile: [],
      viaAlias: ["util/log/log.go#Logger.Info", "util/log/log.go#New"],
      // A build-ignored generator's `package main` does not hide the folder's own package.
      viaGenerator: ["good/log/log.go#Flush"],
      // Nor does a generator's package that matches the path make the folder's own package match.
      viaReversed: [],
      // A constraint that also builds on linux counts, so its `package logger` decides.
      viaOrBuilt: [],
      viaLegacyBuilt: [],
    },
  );
});

test("Go extraction: a method an embedded type promotes, and a method on another call's result, resolve", async () => {
  const graph = await goModuleGraph({
    "enc/enc.go":
      'package enc\n\nimport "strings"\n\n' +
        "type Primitive interface { AppendUint(uint) }\n" +
        "type Array interface {\n\tPrimitive\n\tAppendTime(int)\n}\n" +
        "type Plain interface { AppendTime(int) }\n" +
        "type Num interface { ~int }\n" +
        "type Union interface { int | uint }\n" +
        "type ID int\n" +
        "type Buffer struct{}\n" +
        "func (b *Buffer) AppendUint(uint) {}\n" +
        "func (b *Buffer) Reset() {}\n" +
        "type Wrapped struct {\n\t// the buffer it writes to\n\t*Buffer\n\tn int\n}\n" +
        "type Own struct {\n\t*Buffer\n}\n" +
        "func (o *Own) Reset() {}\n" +
        "type Left struct{}\n" +
        "func (Left) Name() string { return \"\" }\n" +
        "type Right struct{}\n" +
        "func (Right) Name() string { return \"\" }\n" +
        "type Both struct {\n\tLeft\n\tRight\n}\n" +
        "type D1 struct{ D2 }\ntype D2 struct{ D3 }\ntype D3 struct{ D4 }\ntype D4 struct{}\n" +
        "func (D4) Deep() {}\n" +
        "type Ext struct{ strings.Builder }\n" +
        "type Bad struct{ nope.Thing }\n" +
        "func NewWrapped() *Wrapped { return &Wrapped{} }\n" +
        "func Lost() nope.Thing { return nope.Thing{} }\n",
    "enc/use.go":
      "package enc\n\n" +
        "func Fill(a Array) { a.AppendUint(1) }\n" +
        "func NoEmbed(p Plain) { p.AppendUint(1) }\n" +
        "func Clear(w *Wrapped, o *Own) { w.Reset(); o.Reset() }\n" +
        "func Pick(b Both) { b.Name() }\n" +
        "func Deep(d D1) { d.Deep(); d.Gone() }\n" +
        "func UseExt(x Ext) { x.Len() }\n" +
        "func UseBad(x Bad) { x.Len() }\n",
    "main.go":
      'package main\n\nimport (\n\t"example.com/app/enc"\n\t"strings"\n)\n\n' +
        "type Logger struct{}\n" +
        "type Entry struct{}\n" +
        "func New() *Logger { return &Logger{} }\n" +
        "func (l *Logger) With(k string) *Entry { return &Entry{} }\n" +
        "func (e *Entry) With(k string) *Entry { return e }\n" +
        "func (e *Entry) Log() {}\n" +
        "func (e *Entry) Done() {}\n" +
        "func Void() {}\n" +
        "func Builder() *strings.Builder { return nil }\n" +
        "func Marshal(a enc.Array) { a.AppendUint(2) }\n" +
        'func Chain() { New().With("a").With("b").Log() }\n' +
        "func Cross() { enc.NewWrapped().Reset() }\n" +
        'func Direct(e *Entry) { e.With("x") }\n' +
        'func Shadowed() { enc := New(); enc.With("a").Log() }\n' +
        'func Param(l *Logger) { l.With("a").Log() }\n' +
        "func Hidden() { New := func() *Entry { return nil }; New().Log() }\n" +
        "func Indexed(fs []func() *Entry) { fs[0]().Log() }\n" +
        'func Untyped() { thing.With("a").Log() }\n' +
        'func Foreign(x *nope.Thing) { x.With("a").Log() }\n' +
        "func Paren(e *Entry) { (e).Log() }\n" +
        "func NoResult(e *Entry) { e.Done().Log() }\n" +
        "func Missing(e *Entry) { e.Nope().Log() }\n" +
        "func Unknown() { nowhere().Log() }\n" +
        "func NoReturn() { Void().Log() }\n" +
        "func Outside() { Builder().Log() }\n",
  });

  const callers = (target: string) =>
    graph.edges
      .filter((e) => e.relation === "calls" && e.target === target)
      .map((e) => `${e.source} ${e.confidence}`)
      .sort();
  // An interface that embeds another has its methods; one that does not has none of them.
  assert.deepEqual(callers("enc/enc.go#Primitive.AppendUint"), ["enc/use.go#Fill inferred", "main.go#Marshal inferred"]);
  assert.deepEqual(callers("enc/enc.go#Buffer.AppendUint"), []);
  // A struct's own method wins over the one its embedded type has.
  assert.deepEqual(callers("enc/enc.go#Buffer.Reset"), ["enc/use.go#Clear inferred", "main.go#Cross inferred"]);
  assert.deepEqual(callers("enc/enc.go#Own.Reset"), ["enc/use.go#Clear inferred"]);
  // 2 embedded types at one depth with the method make the selector ambiguous: neither is taken.
  assert.deepEqual(callers("enc/enc.go#Left.Name"), []);
  assert.deepEqual(callers("enc/enc.go#Right.Name"), []);
  // Promotion reaches 3 embeddings down; an embedded type from outside the module promotes nothing here.
  assert.deepEqual(callers("enc/enc.go#D4.Deep"), ["enc/use.go#Deep inferred"]);
  const from = (source: string) => graph.edges.filter((e) => e.relation === "calls" && e.source === source);
  assert.deepEqual(from("enc/use.go#UseExt"), []);
  assert.deepEqual(from("enc/use.go#UseBad"), []);
  // Each method in a chain is typed by the one before's first result, never by its name alone; a chain
  // whose start or any step has no type read here is dropped, not guessed.
  assert.deepEqual(callers("main.go#Logger.With"), ["main.go#Chain inferred", "main.go#Param extracted", "main.go#Shadowed inferred"]);
  assert.deepEqual(callers("main.go#Entry.With"), ["main.go#Chain inferred", "main.go#Direct extracted"]);
  assert.deepEqual(callers("main.go#Entry.Log"), ["main.go#Chain inferred", "main.go#Param inferred", "main.go#Shadowed inferred"]);
});

// Every call edge of a graph as `source -> target grade`, sorted.
const goCalls = (graph: GraphV1) =>
  graph.edges
    .filter((e) => e.relation === "calls")
    .map((e) => `${e.source} -> ${e.target} ${e.confidence}`)
    .sort();

test("Go extraction: an embedded type this index cannot read hides a deeper method of the name", async () => {
  const graph = await goModuleGraph({
    // sync.Mutex.Lock sits at depth 1, locker.Lock at depth 2: Go calls the first.
    "p/p.go":
      'package p\n\nimport "sync"\n\n' +
        "type locker struct{}\nfunc (locker) Lock() {}\ntype base struct{ locker }\n" +
        "type T struct {\n\tsync.Mutex\n\tbase\n}\n" +
        "func New() *T { return &T{} }\n" +
        "func Use(t *T) { t.Lock() }\n" +
        "func Held() { x := New(); x.Lock() }\n" +
        "func Chained() { New().Lock() }\n",
    "q/q.go": 'package q\n\nimport "example.com/app/p"\n\nfunc Cross(t *p.T) { t.Lock() }\n',
    // A generic embedded type, an alias and a type of another module are no more readable.
    "g/g.go":
      "package g\n\ntype Box[T any] struct{ v T }\nfunc (b Box[T]) Len() int { return 0 }\n" +
        "type Inner struct{}\nfunc (Inner) Len() int { return 1 }\ntype Mid struct{ Inner }\n" +
        "type T struct {\n\tBox[int]\n\tMid\n}\nfunc Use(t T) { t.Len() }\n",
    "a/a.go":
      'package a\n\nimport "sync"\n\ntype M = sync.Mutex\n' +
        "type locker struct{}\nfunc (locker) Lock() {}\ntype base struct{ locker }\n" +
        "type T struct {\n\tM\n\tbase\n}\nfunc Use(t *T) { t.Lock() }\n",
    "z/z.go":
      'package z\n\nimport "go.uber.org/zap"\n\n' +
        "type sync struct{}\nfunc (sync) Sync() error { return nil }\ntype base struct{ sync }\n" +
        "type T struct {\n\t*zap.Logger\n\tbase\n}\nfunc Use(t *T) { t.Sync() }\n",
    // A method beside an unread type at the same depth is still taken: Go would reject the selector if both had it.
    "w/w.go":
      'package w\n\nimport "sync"\n\ntype Base struct{}\nfunc (*Base) Reset() {}\n' +
        "type W struct {\n\tsync.Mutex\n\t*Base\n}\nfunc Use(w *W) { w.Reset() }\n",
  });
  assert.deepEqual(goCalls(graph), [
    "p/p.go#Held -> p/p.go#New extracted",
    "p/p.go#Chained -> p/p.go#New extracted",
    "w/w.go#Use -> w/w.go#Base.Reset inferred",
  ].sort());
});

test("Go extraction: a field of the name hides the method an embedded type promotes", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\ntype Inner struct{}\nfunc (Inner) Log() {}\n" +
        "type T struct {\n\tLog func()\n\tInner\n}\nfunc Use(t T) { t.Log() }\n" +
        // The field is one level down, on the other branch from the method.
        "type MidField struct{ Log func() }\ntype Deep struct{}\nfunc (Deep) Log() {}\ntype MidDeep struct{ Deep }\n" +
        "type T2 struct {\n\tMidField\n\tMidDeep\n}\nfunc Use2(t T2) { t.Log() }\n" +
        // In a chain the wrong step would type the next call as well.
        "type Entry struct{}\nfunc (*Entry) Log() {}\ntype Other struct{}\nfunc (*Other) Log() {}\n" +
        "func (Inner) Make() *Other { return nil }\n" +
        "type S struct {\n\tMake func() *Entry\n\tInner\n}\nfunc UseS(s *S) { s.Make().Log() }\n" +
        // An embedded field is named by its type, here a func type.
        "type Hook func()\ntype Deeper struct{}\nfunc (Deeper) Hook() {}\n" +
        "type H struct {\n\tHook\n\tDeeper\n}\nfunc UseH(h H) { h.Hook() }\n",
  });
  assert.deepEqual(goCalls(graph), []);
});

test("Go extraction: a type's own method declared once per platform is still its own", async () => {
  const graph = await goModuleGraph({
    "t.go":
      "package p\n\ntype Inner struct{}\nfunc (Inner) Flush() {}\ntype T struct{ Inner }\n" +
        "func New() *T { return &T{} }\nfunc (t *T) Me() *T { return t }\n" +
        "func Direct(t *T) { t.Flush() }\nfunc Held() { x := New(); x.Flush() }\n" +
        "func Chained() { New().Flush() }\nfunc Chained2() { New().Me().Flush() }\n",
    "t_linux.go": "//go:build linux\n\npackage p\n\nfunc (t *T) Flush() {}\n",
    "t_windows.go": "//go:build windows\n\npackage p\n\nfunc (t *T) Flush() {}\n",
    "q/q.go": 'package q\n\nimport "example.com/app"\n\nfunc Cross(t *p.T) { t.Flush() }\nfunc CrossChain() { p.New().Flush() }\n',
  });
  assert.deepEqual(goCalls(graph), [
    "t.go#Held -> t.go#New extracted",
    "t.go#Chained -> t.go#New extracted",
    "t.go#Chained2 -> t.go#New extracted",
    "t.go#Chained2 -> t.go#T.Me inferred",
  ].sort());
});

test("Go extraction: a func literal outside any function has locals of its own that hide an import", async () => {
  const graph = await goModuleGraph({
    "enc/enc.go": "package enc\n\ntype Buffer struct{}\nfunc (*Buffer) Reset() {}\nfunc New() *Buffer { return nil }\n",
    "main.go":
      'package main\n\nimport "example.com/app/enc"\n\n' +
        "type Entry struct{}\nfunc (*Entry) Reset() {}\nfunc (*Entry) New() *Entry { return nil }\n" +
        "var PkgHidden = func(enc *Entry) { enc.New().Reset() }\n",
  });
  assert.deepEqual(goCalls(graph), [
    "main.go -> main.go#Entry.New extracted",
    "main.go -> main.go#Entry.Reset inferred",
  ].sort());
});

test("Go extraction: the shallowest embedded type with the method wins, however deep another branch has it", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\ntype Deep struct{}\nfunc (Deep) F() {}\ntype Mid struct{ Deep }\n" +
        "type Shallow struct{}\nfunc (Shallow) F() {}\n" +
        "type T struct {\n\tMid\n\tShallow\n}\nfunc Use(t T) { t.F() }\n",
  });
  assert.deepEqual(goCalls(graph), ["p.go#Use -> p.go#Shallow.F inferred"]);
});

test("Go extraction: a long call chain is typed without exhausting the stack", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\ntype Logger struct{}\ntype Entry struct{}\n" +
        "func New() *Logger { return nil }\nfunc (l *Logger) With(k string) *Entry { return nil }\n" +
        "func (e *Entry) With(k string) *Entry { return e }\nfunc (e *Entry) Log() {}\n" +
        `func Chain() { New().With("a")${'.With("a")'.repeat(499)}.Log() }\n`,
  });
  assert.ok(goCalls(graph).includes("p.go#Chain -> p.go#Entry.Log inferred"));
});

test("Go extraction: an embedded type named in non-ASCII letters is read, not a reason to drop the file", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\ntype 用户 struct{}\nfunc (用户) Name() string { return \"\" }\n" +
        "type T struct{ *用户 }\nfunc New() *T { return &T{} }\nfunc Use() { New().Name() }\n",
  });
  assert.deepEqual(goCalls(graph), ["p.go#Use -> p.go#New extracted", "p.go#Use -> p.go#用户.Name inferred"]);
});

test("Go extraction: a local assigned from another typed local or from a call chain is typed like it", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\ntype Logger struct{}\ntype Entry struct{}\ntype Other struct{}\nvar Shared *Entry\n" +
        "func New() *Logger { return nil }\nfunc (l *Logger) With(k string) *Entry { return nil }\n" +
        "func (e *Entry) With(k string) *Entry { return e }\nfunc (e *Entry) Info() {}\nfunc (o *Other) Info() {}\n" +
        // A typed parameter or package variable, a result held in a local and a chain's last result each type the copy.
        "func Param(base *Entry) { e := base; e.Info() }\n" +
        "func Held() { base := New().With(\"a\"); e := base; e.Info() }\n" +
        "func Chain() { b := New().With(\"a\"); b.Info() }\n" +
        "func Longer() { b := New().With(\"a\").With(\"b\"); b.Info() }\n" +
        "func Again() { b := New().With(\"a\"); b.With(\"b\").Info() }\n" +
        "func Pair(base *Entry) { x, e := 1, base; _ = x; e.Info() }\n" +
        // A func literal's own variable hides the outer one of the name.
        "func Lit(base *Entry) { f := func(base *Other) { e := base; e.Info() }; f(nil) }\n" +
        "func Outer(base *Entry) { f := func() { e := base; e.Info() }; f() }\n" +
        "func Package() { e := Shared; e.Info() }\n" +
        // Nothing here has a type this index can read.
        "func Unknown() { e := nope; e.Info() }\n" +
        "func Blank() { base := mk(); f := func() { e := base; e.Info() }; f() }\n" +
        "func Inner() { base := mk(); f := func() { base := mk(); e := base; e.Info() }; f() }\n" +
        "func Hidden() { New := mk; b := New().With(\"a\"); b.Info() }\n" +
        "func Gap() { b := New().Nope().With(\"a\"); b.Info() }\n" +
        "func Literal() { e := func() *Entry { return nil }(); e.Info() }\n" +
        "func Field(t struct{ b *Entry }) { e := t.b.With(\"a\"); e.Info() }\n" +
        "func Clash(base *Entry, other *Other) { e := base; { e := other; _ = e }; e.Info() }\n",
  });
  const callers = (target: string) =>
    graph.edges
      .filter((e) => e.relation === "calls" && e.target === target)
      .map((e) => `${e.source} ${e.confidence}`)
      .sort();
  assert.deepEqual(callers("p.go#Entry.Info"), [
    "p.go#Again inferred", "p.go#Chain inferred", "p.go#Held inferred", "p.go#Longer inferred",
    "p.go#Outer extracted", "p.go#Package extracted", "p.go#Pair extracted", "p.go#Param extracted",
  ]);
  assert.deepEqual(callers("p.go#Other.Info"), ["p.go#Lit extracted"]);
});

test("Go extraction: a name a local function value or a parameter hides is not the package function", async () => {
  const graph = await goModuleGraph({
    "p.go":
      "package p\n\nfunc New() int { return 0 }\n" +
        "func Local() { New := func() {}; New() }\n" +
        "func Param(New func()) { New() }\n" +
        "func Var() { var New = func() {}; New() }\n" +
        "func Range(fs []func()) { for _, New := range fs { New() } }\n" +
        "func Switch(v any) { switch New := v.(type) { case func(): New() } }\n" +
        "func Captured() { New := func() {}; _ = func() { New() } }\n" +
        "func Own() { _ = func(New func()) { New() } }\n" +
        "func Result() (New func()) { New = func() {}; New(); return }\n" +
        "type T struct{}\nfunc (New T) Recv() { New() }\n" +
        // Where no binding is in scope at the call, the package function is the callee.
        "func Before() { New(); New := func() {}; New() }\n" +
        "func Sibling() { if true { New := func() {}; _ = New }; New() }\n" +
        "func Right() { New := New(); _ = New }\n" +
        "func Outside() { _ = func(New func()) {}; New() }\n" +
        "func Plain() { New() }\n" +
        "func Field(t struct{ New func() }) { t.New() }\n",
  });
  assert.deepEqual(goCalls(graph), [
    "p.go#Before -> p.go#New extracted",
    "p.go#Outside -> p.go#New extracted",
    "p.go#Plain -> p.go#New extracted",
    "p.go#Right -> p.go#New extracted",
    "p.go#Sibling -> p.go#New extracted",
  ]);
});
