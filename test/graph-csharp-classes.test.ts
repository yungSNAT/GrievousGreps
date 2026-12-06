import assert from "node:assert/strict";
import { test } from "node:test";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { csharpMethod, indexCsharpClasses } from "../src/graph/csharp.js";

// A null answer leaves the call to the name lookup, so its edges are the name lookup's by construction.
test("A C# call that overloads on the chain or 2 same-named bases leave open stays unresolved", async () => {
  await warmGenericGrammars(["c_sharp"]);
  const answers = (sources: Record<string, string>) => {
    const raw = Object.entries(sources).flatMap(([path, source]) => extractGeneric(path, source, "c_sharp").rawEdges);
    const index = indexCsharpClasses(raw);
    return raw.filter(e => e.viaMember && e.name === "M").map(e => csharpMethod(index, e));
  };
  // Base method, derived method of the same name and count, call, and what C# calls by the language rules (not compiled).
  for (const [base, derived, call, compiler] of [
    ["void M(int x) {}", "void M(object x) {}", "M(5)", "D.M(object)"],
    ["void M(object x) {}", "void M(int x) {}", "M(\"s\")", "B.M(object)"],
    ["void M(object x) {}", "void M(int x) {}", "M(5)", "D.M(int)"],
    ["void M() {}", "T M<T>() => default;", "M()", "B.M()"],
    ["void M(int x) {}", "void M(ref int x) {}", "M(x)", "B.M(int)"],
  ]) {
    const sources = {
      "Web/B.cs": `namespace App.Web; class B { protected ${base} }`,
      "Web/D.cs": `namespace App.Web; class D : B { ${derived} void Run(int x) { ${call}; } }`,
    };
    assert.deepEqual(answers(sources), [null], `${derived} with ${base}: C# calls ${compiler}`);
  }
  // An override or a `new` method repeats the base's signature, so the nearest is taken.
  assert.deepEqual(answers({
    "Web/B.cs": "namespace App.Web; class B { protected virtual void M(int x) {} }",
    "Web/D.cs": "namespace App.Web; class D : B { protected override void M(int x) {} void Run() { M(5); } }",
  }), [{ kind: "method", target: "Web/D.cs#M" }]);
  // A method found nearer hides a base field of the name.
  assert.deepEqual(answers({
    "Web/B.cs": "namespace App.Web; class B { protected System.Action M; }",
    "Web/D.cs": "namespace App.Web; class D : B { void M(int x) {} void Run() { M(5); } }",
  }), [{ kind: "method", target: "Web/D.cs#M" }]);
  // 2 projects declare the base: either may be the one compiled, so neither is read, also past a method found nearer.
  for (const own of ["", "void M(int x) {}"]) {
    assert.deepEqual(answers({
      "One/B.cs": "namespace App.Web; class B { protected void M(int x) {} }",
      "Two/B.cs": "namespace App.Web; class B { protected void M(string x) {} }",
      "One/D.cs": `namespace App.Web; class D : B { ${own} void Run() { M(5); } }`,
    }), [null], own);
  }
});

test("C# class indexing respects the namespace and supported base syntax", async () => {
  await warmGenericGrammars(["c_sharp"]);
  const extract = (source: string) => extractGeneric("Input.cs", source, "c_sharp").rawEdges;
  const shapes = (source: string) => extract(source).flatMap(e => e.csharpClass ? [e.csharpClass] : []);
  // A file that does not parse, or has a file-scoped namespace in each arm of `#if`, gives no classes; a nested class is not read.
  assert.deepEqual(shapes("class Broken { void M( }"), []);
  assert.deepEqual(shapes("#if A\nnamespace App;\n#else\nnamespace Other;\n#endif\nclass C {}"), []);
  const nested = shapes("namespace App { class Outer { class Inner {} } class Marker; }");
  assert.deepEqual(nested.map(c => c.key).sort(), ["App.Marker`0", "App.Outer`0"]);
  const delegates = shapes("namespace App; delegate void Notify(); class C { delegate int Inner(); }");
  assert.deepEqual(delegates.filter(c => c.delegate).map(c => c.name), ["Notify", "Inner"]);
  for (const source of [
    "using Alias = App.Base; namespace App; class C : Alias {}",
    "namespace App; class C : global::App.Base<string> {}",
    "namespace App; class C : Base<> {}",
  ]) assert.equal(shapes(source)[0].base, null, source);
  assert.equal(shapes("namespace App; class C {}")[0].base, undefined);
  for (const source of ["class D { var (a, b) = (1, 2); }", "class D { int (a, b); }", "class D { event System.Action (a, b); }"]) {
    assert.ok(extractGeneric("Input.cs", source, "c_sharp").nodes.some(n => n.kind === "class" && n.name === "D"), source);
  }
  // An alias that does not name the base leaves it readable.
  assert.equal(shapes("using Json = System.Text.Json.JsonSerializer; namespace App; class C : Base {}")[0].base, "App.Base`0");
  // C# looks in the class chain before a `using static` import, so the call is read.
  const lexical = extract("using static App.Helper; namespace App; class C : B { void M() { F(); } }");
  assert.ok(lexical.some(e => e.name === "F" && e.recvType));
  const qualified = extract("namespace App; class C : B { void M(C o) { o.F(); } }");
  assert.ok(qualified.some(e => e.name === "F" && !e.viaMember));
});
