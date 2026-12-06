import assert from "node:assert/strict";
import { test } from "node:test";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { csharpMethod, indexCsharpClasses } from "../src/graph/csharp.js";

// Each block: a label, then the answer for the one call in a method `Run`, then a file per line. `method <id>` is
// the method linked, `lookup <reason>` leaves the call to the name lookup for the condition named, `delegate` and
// `local` link no method, and `unstamped` is a call the walk never sees. What C# calls follows the language rules;
// no row was compiled. Rows marked (review) are confident wrong edges an earlier revision gave.
const rows = String.raw`
own method | method Web/D.cs#M
Web/D.cs: namespace App.Web; class D { void M() {} void Run() { M(); } }

base method in the same namespace | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(1); } }

method 2 bases up, past a private one of the name | method Web/A.cs#M
Web/A.cs: namespace App.Web; class A { protected void M() {} } class B : A { private void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

internal and private protected base methods | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { private protected void M() {} internal void N() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

nearer overload taking another count is read past | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { void M(int x, int y) {} void Run() { M(1); } }

optional and params parameters on the one method | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M(int x = 0, params int[] rest) {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(1, 2, 3); } }

override in predefined types | method Web/D.cs#M
Web/B.cs: namespace App.Web; class B { protected virtual void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { protected override void M(int x) {} void Run() { M(5); } }

new method in predefined types | method Web/D.cs#M
Web/B.cs: namespace App.Web; class B { protected void M(ref int x, string s) {} }
Web/D.cs: namespace App.Web; class D : B { new void M(ref int x, string s) {} void Run() { M(ref x, ""); } }

override of object's ToString | method Web/D.cs#ToString
Web/D.cs: namespace App.Web; class D { public override string ToString() => ""; void Run() { ToString(); } }

root base list starts with an interface the repository declares | method Web/D.cs#M
Web/I.cs: namespace App.Web; interface IThing { void M(); }
Web/D.cs: namespace App.Web; class D : IThing { public void M() {} void Run() { M(); } }

generic base, the one method of the name | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B<T> { protected void M(T x) {} }
Web/D.cs: namespace App.Web; class D : B<int> { void Run() { M(5); } }

generic method, the one of the name | method Web/D.cs#M
Web/D.cs: namespace App.Web; class D { T M<T>(T x) => x; void Run() { M(5); } }

method nearer than a base delegate field | method Web/D.cs#M
Web/B.cs: namespace App.Web; class B { protected System.Action M; }
Web/D.cs: namespace App.Web; class D : B { void M(int x) {} void Run() { M(5); } }

explicit interface method is no member by its simple name | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; interface I { void M(); } class D : B, I { void I.M() {} void Run() { M(); } }

using static loses to the chain | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: using static App.Tools.Helpers; namespace App.Web; class D : B { void Run() { M(); } }

alias that does not name the base | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: using Json = System.Text.Json.JsonSerializer; namespace App.Web; class D : B { void Run() { M(); } }

name with an escape | method Web/D.cs#M
Web/D.cs: namespace App.Web; class D { void M() {} void Run() { @M(); } }

delegate-typed property nearest | delegate
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { new System.Action M { get; } void Run() { M(); } }

event nearest | delegate
Web/D.cs: namespace App.Web; class D { event System.Action M; void Run() { M(); } }

local function in the enclosing block | local
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); void M() {} } }

caller in a partial class | lookup partial
Web/D.cs: namespace App.Web; partial class D { void M() {} void Run() { M(); } }

partial base | lookup partial
Web/B.cs: namespace App.Web; partial class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

partial class whose base a generated part declares (review) | lookup partial
Pages/D.razor.cs: namespace App.Pages; public partial class D { void Run() { M(); } }
Shared/Base.cs: namespace App.Shared; public class Base { protected void M() {} }

partial method declared in one part, implemented in another | lookup partial
A/One.cs: namespace App.Web; partial class D { partial void M(); void Run() { M(); } }
A/Two.cs: namespace App.Web; partial class D { partial void M() { } }

nearer partial part under #if (review) | lookup partial
Web/B.cs: namespace App.Web; class B { protected void M() {} }
A/One.cs: namespace App.Web; partial class D : B { void Run() { M(); } }
A/Two.cs: namespace App.Web;\n#if WINDOWS\npartial class D { new void M() {} }\n#endif

external base (review) | lookup base
Web/B.cs: namespace App.Web; class B : Framework { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M("s"); } }

own method beside an external base | lookup base
Web/D.cs: namespace App.Web; class D : System.Windows.Forms.Form { void M() {} void Run() { M(); } }

base in a parent namespace | lookup base
Root.cs: namespace App { class B { protected void M() {} } }
Web/D.cs: namespace App.Web { class D : B { void Run() { M(); } } }

base through a using | lookup base
Core/B.cs: namespace App.Core { public class B { protected void M() {} } }
Web/D.cs: using App.Core; namespace App.Web { class D : B { void Run() { M(); } } }

base through an alias | lookup base
Core/B.cs: namespace App.Core { public class B { protected void M() {} } }
Web/D.cs: using B = App.Core.B; namespace App.Web; class D : B { void Run() { M(); } }

qualified base | lookup base
Core/B.cs: namespace App.Core { public class B { protected void M() {} } }
Web/D.cs: namespace App.Web; class D : App.Core.B { void Run() { M(); } }

nested base | lookup base
Web/O.cs: namespace App.Web; class O { public class B { protected void M() {} } }
Web/D.cs: namespace App.Web; class D : O.B { void Run() { M(); } }

base key 2 projects declare | lookup base
One/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Two/B.cs: namespace App.Web; class B { protected void M(string x) {} }
One/D.cs: namespace App.Web; class D : B { void M(int x) {} void Run() { M(5); } }

base declared in both arms of #if | lookup base
Web/B.cs: namespace App.Web;\n#if A\nclass B { protected void M() {} }\n#else\nclass B { }\n#endif
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

base in a file that does not parse | lookup base
Web/B.cs: namespace App.Web; class B { protected void M() {} } class Torn { void T( }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

base key both an interface and a class | lookup base
One/B.cs: namespace App.Web; interface B { }
Two/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

cycle | lookup base
Web/D.cs: namespace App.Web; class D : C { void M() {} void Run() { M(); } } class C : D { }

interface nested in a class, not found by its simple name | lookup base
Web/O.cs: namespace App.Web; class O { public interface I { } }
Web/D.cs: namespace App.Web; class D : I { void M() {} void Run() { M(); } }

file-local class in another file | lookup base
Web/X.cs: namespace App.Web; file class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

file-local interface in another file | lookup base
Web/X.cs: namespace App.Web; file interface IThing { }
Web/D.cs: namespace App.Web; class D : IThing { void M() {} void Run() { M(); } }

record base (not indexed) | lookup base
Web/B.cs: namespace App.Web; record B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { M(); } }

field of another type nearest | lookup member
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { new int M; void Run() { M(); } }

nested type named as the method | lookup member
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { new class M { } void Run() { M(); } }

Equals beside object's Equals(object) (review) | lookup overload
Web/D.cs: namespace App.Web; class D { public bool Equals(D other) => true; bool Run(object o) => Equals(o); }

generic types spelt alike in 2 classes (review) | lookup overload
Web/B.cs: namespace App.Web; class B<T> { protected void M(T x) {} }
Web/D.cs: namespace App.Web; class D<T> : B<int> { void M(T x) {} void Run() { M(5); } }

new method in a type 2 usings may name differently (review) | lookup overload
Web/B.cs: using One; namespace App.Web; class B { protected void M(Item x) {} }
Web/D.cs: using Two; namespace App.Web; class D : B { new void M(Item x) {} void Run(One.Item i) { M(i); } }

derived M(object), base M(int) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { void M(object x) {} void Run() { M(5); } }

derived M(int), base M(object) (review) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M(object x) {} }
Web/D.cs: namespace App.Web; class D : B { void M(int x) {} void Run() { M("s"); } }

derived M(int), base M(string) (review) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M(string x) {} }
Web/D.cs: namespace App.Web; class D : B { void M(int x) {} void Run() { M("s"); } }

derived generic T M<T>(), base M() (review) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { T M<T>() => default; void Run() { M(); } }

derived new M(ref int), base M(int) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { new void M(ref int x) {} void Run() { M(x); } }

same signature with neither marker | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M(int x) {} }
Web/D.cs: namespace App.Web; class D : B { void M(int x) {} void Run() { M(5); } }

int and System.Int32 | lookup overload
Web/B.cs: namespace App.Web; class B { protected virtual void M(System.Int32 x) {} }
Web/D.cs: namespace App.Web; class D : B { protected override void M(int x) {} void Run() { M(5); } }

new method under #if (review) | lookup overload
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B {\n#if X\nnew void M() {}\n#endif\nvoid Run() { M(); } }

2 overloads in one class, or one per arm of #if | lookup overload
Web/D.cs: namespace App.Web; class D {\n#if A\nvoid M(int x) {}\n#else\nvoid M(string x) {}\n#endif\nvoid Run() { M(5); } }

object's method alone | lookup object
Web/D.cs: namespace App.Web; class D { void Run() { GetHashCode(); } }

interface default method, not inherited by the class | lookup undeclared
Web/I.cs: namespace App.Web; interface IThing { void M() {} }
Web/D.cs: namespace App.Web; class D : IThing { void Run() { M(); } }

local named like the base type | method Web/B.cs#M
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { B B = null; M(); } }

name the chain does not declare | lookup undeclared
Web/D.cs: namespace App.Web; class D { void Run() { M(); } }

local of the name (review) | unstamped
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run(object o) { if (o is not System.Action M) return; M(); } }

primary constructor parameter of a delegate type (review) | unstamped
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D(System.Action M) : B { void Run() { M(); } }

local spelt with an escape (review) | unstamped
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { System.Action M = null; M(); } }

query range variable (review) | unstamped
Web/B.cs: namespace App.Web; class B { protected int M() => 1; }
Web/D.cs: namespace App.Web; class D : B { object Run(System.Func<int>[] xs) => from M in xs select M(); }

this receiver | unstamped
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { this.M(); } }

base receiver | unstamped
Web/B.cs: namespace App.Web; class B { protected void M() {} }
Web/D.cs: namespace App.Web; class D : B { void Run() { base.M(); } }

struct caller | unstamped
Web/D.cs: namespace App.Web; struct D { void M() {} void Run() { M(); } }

nested class caller | unstamped
Web/O.cs: namespace App.Web; class O { void M() {} class D { void Run() { M(); } } }

record caller | unstamped
Web/D.cs: namespace App.Web; record D { void M() {} void Run() { M(); } }
`;

test("The C# walk links a method only when every condition holds, and names the one that failed", async () => {
  await warmGenericGrammars(["c_sharp"]);
  for (const block of rows.trim().split(/\n\s*\n/)) {
    const [head, ...files] = block.split(/\r?\n/);
    const [label, expected] = head.split(" | ");
    const raw = files.flatMap(line => extractGeneric(line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2).replace(/\\n/g, "\n"), "c_sharp").rawEdges);
    const index = indexCsharpClasses(raw);
    const calls = raw.filter(e => e.relation === "calls" && e.source.endsWith("#Run"));
    assert.equal(calls.length, 1, label);
    const call = calls[0].viaMember ? csharpMethod(index, calls[0]) : undefined;
    const answer = !call ? "unstamped" : call.kind === "method" ? `method ${call.target}` : call.kind === "lookup" ? `lookup ${call.reason}` : call.kind;
    assert.equal(answer, expected, label);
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
