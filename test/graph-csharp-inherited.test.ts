import assert from "node:assert/strict";
import { test } from "node:test";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { resolveEdges } from "../src/graph/resolve.js";
import type { RawEdge } from "../src/graph/extract.js";
import { csharpMethod, indexCsharpClasses } from "../src/graph/csharp.js";

// Every edge the name lookup alone gives for these fixtures is kept, or given up only on positive evidence:
// the class chain names another method, or a local function in an enclosing block or a delegate-typed member of
// the name is what is called. A call the resolver leaves alone has the name lookup's result by construction.
const seen = { kept: 0, method: 0, local: 0, delegate: 0, added: 0 };

/** Extracts and resolves the sources, and checks every difference from the name lookup alone. */
function resolveAll(sources: Record<string, string>) {
  const parts = Object.entries(sources).map(([path, source]) => extractGeneric(path, source, "c_sharp"));
  const nodes = parts.flatMap(part => part.nodes);
  const raw = parts.flatMap(part => part.rawEdges);
  const edges = resolveEdges(nodes, raw);
  const index = indexCsharpClasses(raw);
  const answers = raw.filter(e => e.viaMember).map(e => ({ ...e, call: csharpMethod(index, e) }));
  const key = (e: { source: string; relation: string; target: string }) => `${e.source} ${e.relation} ${e.target}`;
  const kept = new Set(edges.map(key));
  // The name lookup saw no class shapes and each C# call as the extractor's plain edge.
  const plain = (e: RawEdge): RawEdge => e.viaMember ? { source: e.source, relation: e.relation, file: e.file, name: e.name } : e;
  const before = resolveEdges(nodes, raw.filter(e => !e.csharpClass).map(plain));
  const names = new Map(nodes.map(node => [node.id, node.name]));
  for (const e of before) {
    if (kept.has(key(e))) {
      seen.kept++;
      continue;
    }
    const calls = answers.filter(a => a.source === e.source && a.name === names.get(e.target)).map(a => a.call);
    assert.ok(calls.length && calls.every(c => c && (c.kind !== "method" || kept.has(`${e.source} calls ${c.target}`))), `dropped ${key(e)}`);
    for (const kind of new Set(calls.map(c => c!.kind))) seen[kind]++;
  }
  const was = new Set(before.map(key));
  for (const e of edges.filter(e => e.relation === "calls" && !was.has(key(e)))) {
    assert.ok(answers.some(a => a.source === e.source && a.call?.kind === "method" && a.call.target === e.target), `added ${key(e)}`);
    seen.added++;
  }
  return { nodes, edges };
}

test("C# calls reach their declared class hierarchy across files", async () => {
  await warmGenericGrammars(["c_sharp"]);
  const sources = {
    "Base.cs": `namespace Example;
      class Base<T, V> {
        protected string Describe(string value) => value;
        private string Secret() => "";
        protected static string Shared() => "";
        protected string Optional(string value = "") => value;
        protected string Many(params string[] values) => "";
        protected string Format(string value) => value;
        protected string Format(int value) => "";
        protected void Assign<V2>(ref V2 slot, V2 value) => slot = value;
        protected string Label() => "";
      }
      class Base<T> { protected string Describe(string value) => value; }`,
    "Other.cs": `namespace Elsewhere {
      class Base<T, V> { protected string Describe(string value) => value; protected string Label() => ""; }
    }`,
    "Async.cs": `namespace Example;
      class AsyncBase<T, V> { protected string Describe(string value) => value; }`,
    "Partial.cs": `namespace Example;
      partial class SharedType { protected string Describe(string value) => value; }`,
    "Duplicate.cs": `namespace Example;
      class Several { protected string Describe(string value) => value; string Self(string v) => Describe(v); }`,
    "Split/One.cs": `namespace Example;
      partial class Split : Base<int, string> { string First(string v) => Second(v); }`,
    "Split/Two.cs": `namespace Example;
      partial class Split { string Second(string v) => v; string Third(string v) => Describe(v); }`,
    "Spread/Near.cs": `namespace Example;
      partial class Spread : Base<int, string> { string Near(string v) => Close(v); string Close(string v) => v; string Far(string v) => Describe(v); }`,
    "OtherProject/Spread.cs": `namespace Example;
      partial class Spread { }`,
    "Cycle.cs": `namespace Example;
      class CycleA : CycleB { string Loop(string v) => Describe(v); }
      class CycleB : CycleA { }
      class Itself : Itself { string Me(string v) => Describe(v); }`,
    "Hiding.cs": `namespace Example;
      class WithNew : Base<int, string> { new string Describe(string value) => value; string FromNew(string v) => Describe(v); }`,
    "Overriding.cs": `namespace Example;
      class WithOverride : Base<int, string> { protected override string Describe(string value) => value; string FromOverride(string v) => Describe(v); }`,
    "Conditional.cs": `namespace Example;
      class Conditional : Base<int, string> {
#if DEBUG
        new string Describe(string value) => value;
#endif
        string FromConditional(string v) => Describe(v);
      }`,
    "Explicit.cs": `namespace Example;
      class WithExplicit : Base<int, string>, IDescribe { string IDescribe.Describe(string value) => value; string FromExplicit(string v) => Describe(v); string ExplicitControl() => Label(); }`,
    "Primary.cs": `namespace Example;
      class Primary(System.Func<string, string> Describe) : Base<int, string> { string FromPrimary(string v) => Describe(v); string PrimaryControl() => Label(); }`,
    "OtherProject/Also.cs": `namespace Example;
      class Several { protected string Describe(string value) => value; }`,
    "Derived.cs": `namespace Example;
      class Derived<T> : /* the shared overloads */ Base<T, string> {
        string Render(string value) => Describe(value);
        string ViaBlock(string value) { return Describe(value); }
        string Overloaded(string value) => Format(value);
        string Local(System.Func<string, string> Describe) => Describe("");
        string Private() => Secret();
        string StaticHelper() => Shared();
        string WithDefault() => Optional();
        string WithMany() => Many("first", "second");
        string VariadicCaller(params string[] words) => Describe(words[0]);
        string Tuple(System.Func<string,string> action, string value) {
          var (Describe, ignored) = (action, 0); return Describe(value);
        }
        string ForeachTuple((System.Func<string,string>, int)[] items, string value) {
          foreach (var (Describe, ignored) in items) return Describe(value);
          return value;
        }
        string Foreach(System.Func<string,string>[] items, string value) {
          foreach (var Describe in items) return Describe(value);
          return value;
        }
        string Lambda(System.Func<string,string> item, string value) {
          System.Func<System.Func<string,string>, string> call = Describe => Describe(value);
          return call(item);
        }
        string Explicit(Unrelated other, string value) => other.Unknown(value);
        void Store(ref string slot, string v) => Assign(ref slot, v);
        object FromQuery(System.Func<string, string>[] fs) => from Describe in fs select Describe("");
        object FromLet(System.Func<string, string>[] fs) => from f in fs let Describe = f select Describe("");
        object FromJoin(System.Func<string, string>[] fs) => from f in fs join Describe in fs on f equals Describe select Describe("");
        string FromRecursive(object o) => o is Handler { } Describe ? Describe("") : "";
        string FromDesignation(object o) => o switch { var (Describe, _) => Describe(""), _ => "" };
        string InBlock(System.Func<string, string> f) { { var Describe = f; return Describe(""); } }
        string FromOut(System.Func<string, string> f) { Pass(f, out var Describe); return Describe(""); }
        string LocalLater() { return Describe(""); string Describe(string s) => s; }
      }
      class Indirect<T> : Derived<T> { string Child(string v) => Describe(v); }
      class AsyncChild : AsyncBase<int, string> { string AsyncRender(string v) => Describe(v); }
      class Unrelated { string Unknown(string value) => Describe(value); }
      class Broken<T> : Base<T, T, int> { string WrongArity(string v) => Describe(v); }
      class FromPartial : SharedType { string Partial(string v) => Describe(v); }
      class FromSeveral : Several { string Ambiguous(string v) => Describe(v); }
      class Hidden : Base<int, string> {
        System.Func<string,string> @Describe;
        string Delegate(string v) => Describe(v);
      }
      class WithProperty : Base<int,string> {
        new System.Func<string,string> Describe { get; set; }
        string FromProperty(string v) => Describe(v);
      }
      class WithEvent : Base<int,string> {
        new event System.Func<string,string> Describe;
        string FromEvent(string v) => Describe(v);
      }
      class WithGeneric : Base<int,string> {
        string Describe<K>(K v) => "";
        string FromGeneric(string v) => Describe(v);
      }`,
  };
  const { nodes, edges } = resolveAll(sources);
  const targets = (source: string, relation = "calls") => {
    const id = source.includes("#") ? source : `Derived.cs#${source}`;
    assert.ok(nodes.some(node => node.id === id), id);
    return edges.filter(edge => edge.source === id && edge.relation === relation).map(edge => edge.target);
  };
  const only = (path: string, name: string, kind = "method") => {
    const found = nodes.filter(node => node.path === path && node.name === name && node.kind === kind);
    assert.equal(found.length, 1, `${path} ${name}`);
    return found[0].id;
  };
  for (const name of ["Render", "ViaBlock", "Child"]) {
    assert.deepEqual(targets(name), ["Base.cs#Describe"], name);
  }
  assert.deepEqual(targets("AsyncRender"), ["Async.cs#Describe"]);
  assert.deepEqual(targets("StaticHelper"), ["Base.cs#Shared"]);
  // A private base method is passed over; with nothing above it, the name lookup decides.
  assert.deepEqual(targets("Private"), ["Base.cs#Secret"]);
  assert.deepEqual(targets("WithDefault"), ["Base.cs#Optional"]);
  assert.deepEqual(targets("WithMany"), ["Base.cs#Many"]);
  assert.deepEqual(targets("VariadicCaller"), ["Base.cs#Describe"]);
  assert.deepEqual(targets("Store"), ["Base.cs#Assign"]);
  assert.deepEqual(targets("Partial"), ["Partial.cs#Describe"]);
  assert.deepEqual(targets("FromGeneric"), [only("Derived.cs", "Describe")]);
  // A partial class is every part in its folder; a duplicated class key is only its own declaration.
  assert.deepEqual(targets("Split/One.cs#First"), ["Split/Two.cs#Second"]);
  assert.deepEqual(targets("Split/Two.cs#Third"), ["Base.cs#Describe"]);
  assert.deepEqual(targets("Spread/Near.cs#Near"), ["Spread/Near.cs#Close"]);
  assert.deepEqual(targets("Spread/Near.cs#Far"), []);
  assert.deepEqual(targets("Duplicate.cs#Self"), ["Duplicate.cs#Describe"]);
  // The nearest declaration wins, also when it is a new, override or conditional method.
  assert.deepEqual(targets("Hiding.cs#FromNew"), ["Hiding.cs#Describe"]);
  assert.deepEqual(targets("Overriding.cs#FromOverride"), ["Overriding.cs#Describe"]);
  assert.deepEqual(targets("Conditional.cs#FromConditional"), ["Conditional.cs#Describe"]);
  for (const id of ["Cycle.cs#Loop", "Cycle.cs#Me"]) {
    assert.deepEqual(targets(id), [], id);
  }
  // A primary constructor parameter of the name leaves the call to the name lookup, which finds no one `Describe`.
  assert.deepEqual(targets("Primary.cs#FromPrimary"), []);
  // An explicit interface implementation is no member by its simple name, so the base method is called.
  assert.deepEqual(targets("Explicit.cs#FromExplicit"), ["Base.cs#Describe"]);
  // Positive controls: these classes parse and walk (`Label` is ambiguous by name alone).
  assert.deepEqual(targets("Primary.cs#PrimaryControl"), ["Base.cs#Label"]);
  assert.deepEqual(targets("Explicit.cs#ExplicitControl"), ["Base.cs#Label"]);
  // A base with no matching arity, a key 2 projects declare, or a name the chain does not declare settles
  // nothing: the name lookup decides, and here it takes this file's one `Describe` method.
  for (const name of ["WrongArity", "Ambiguous", "Unknown"]) {
    assert.deepEqual(targets(name), [only("Derived.cs", "Describe")], name);
  }
  // A call with an explicit receiver keeps the name lookup; the inheritance walk would drop it.
  assert.deepEqual(targets("Explicit"), ["Derived.cs#Unknown"]);
  const base = nodes.find(node => node.path === "Base.cs" && node.kind === "class")!.id;
  assert.deepEqual(targets(only("Derived.cs", "Derived", "class"), "extends"), [base]);
  assert.deepEqual(targets("Split/One.cs#Split", "extends"), [base]);
  assert.deepEqual(targets("Split/Two.cs#Split", "extends"), []);
  // A name the method uses as a variable of any kind keeps the name lookup, here this file's one `Describe`.
  for (const name of [
    "Local", "Tuple", "ForeachTuple", "Foreach", "Lambda", "FromDesignation", "InBlock", "FromOut",
    "FromQuery", "FromLet", "FromJoin", "FromRecursive",
  ]) {
    assert.deepEqual(targets(name), [only("Derived.cs", "Describe")], name);
  }
  // A local function in an enclosing block, or a delegate-typed member of the chain, is what is called;
  // 2 overloads taking the count leave the name lookup, which links neither.
  for (const name of ["Delegate", "FromProperty", "FromEvent", "LocalLater", "Overloaded"]) {
    assert.deepEqual(targets(name), [], name);
  }
});

test("C# calls keep the name lookup where the walk cannot read the chain, and only there", async () => {
  await warmGenericGrammars(["c_sharp"]);
  // Every graph holds one `Close`, which `Plain`'s read chain does not declare, so the name lookup's guess stays.
  const shared = {
    "Other/Closer.cs": "namespace App.Other { class Closer { public void Close() {} } }",
    "Web/Logger.cs": "namespace App.Web; class Logger { protected void Write(string m) {} }",
    "Web/Plain.cs": "namespace App.Web; class Plain : Logger { void Shut() { Close(); } }",
  };
  // Each block: a label, the caller and its one expected target, then a file per line.
  const cases = String.raw`
base through a using | Web/Svc.cs#Run -> Core/Service.cs#FromUsing
Core/Service.cs: namespace App.Core { public class Service { protected void FromUsing() {} } }
Web/Svc.cs: using App.Core; namespace App.Web { class Svc : Service { void Run() { FromUsing(); } } }

base in a parent namespace | Web/Child.cs#Run -> Root.cs#FromParent
Root.cs: namespace App { class Root { protected void FromParent() {} } }
Web/Child.cs: namespace App.Web { class Child : Root { void Run() { FromParent(); } } }

qualified base | Web/Q.cs#Run -> Core/Service.cs#FromQualified
Core/Service.cs: namespace App.Core { public class Service { protected void FromQualified() {} } }
Web/Q.cs: namespace App.Web; class Q : App.Core.Service { void Run() { FromQualified(); } }

base in a file with a parse error | Web/User.cs#Run -> Web/Faulty.cs#FromFaulty
Web/Faulty.cs: namespace App.Web; class Faulty { protected void FromFaulty() {} } class Torn { void T( }
Web/User.cs: namespace App.Web; class User : Faulty { void Run() { FromFaulty(); } }

partial class with parts in 2 folders | A/Wide.cs#Run -> B/Wide.cs#FromOtherPart
A/Wide.cs: namespace App.Web; partial class Wide { void Run() { FromOtherPart(); } }
B/Wide.cs: namespace App.Web; partial class Wide { void FromOtherPart() {} }

partial base with parts in 2 folders | Web/Narrow.cs#Run -> B/Wide.cs#FromWideBase
A/Wide.cs: namespace App.Web; partial class Wide { }
B/Wide.cs: namespace App.Web; partial class Wide { protected void FromWideBase() {} }
Web/Narrow.cs: namespace App.Web; class Narrow : Wide { void Run() { FromWideBase(); } }

base key declared twice | Web/Kid.cs#Run -> P1/Twin.cs#FromTwin
P1/Twin.cs: namespace App.Web; class Twin { protected void FromTwin() {} }
P2/Twin.cs: namespace App.Web; class Twin { }
Web/Kid.cs: namespace App.Web; class Kid : Twin { void Run() { FromTwin(); } }

no overload taking that many arguments | Web/Odd.cs#Run -> Web/Odd.cs#Pair
Web/Odd.cs: namespace App.Web; class Odd : Logger { void Pair(int a, int b) {} void Run() { Pair(1); } }

static method a global using static may import | Web/Aided.cs#Run -> Tools.cs#Assist
GlobalUsings.cs: global using static App.Tools.Helpers;
Tools.cs: namespace App.Tools; static class Helpers { public static void Assist() {} }
Web/Aided.cs: namespace App.Web; class Aided : Logger { void Run() { Assist(); } }

internal base method (read chain) | Web/Inner.cs#Run -> Web/Inner.cs#Help
Web/Inner.cs: namespace App.Web; class Holder { internal void Help() {} } class Helped : Holder { void Run() { Help(); } }

private protected base method (read chain) | Web/Guarded.cs#Run -> Web/Guarded.cs#Check
Web/Guarded.cs: namespace App.Web; class Guard { private protected void Check() {} } class Guarded : Guard { void Run() { Check(); } }

alias that does not name the base (read chain) | Web/Aliased.cs#Run -> Web/Logger.cs#Write
Web/Aliased.cs: using Json = System.Text.Json.JsonSerializer; namespace App.Web; class Aliased : Logger { void Run() { Write(""); } }

own overload with another argument count (read chain) | Web/Special.cs#Run -> Web/Logger.cs#Write
Web/Special.cs: namespace App.Web; class Special : Logger { void Write(string m, int level) {} void Run() { Write("x"); } }

partial part under #if (read chain) | A/One.cs#Run -> A/Two.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Run() { Helper(); } }
A/Two.cs: namespace App.Web;\n#if WINDOWS\npartial class P { void Helper() {} }\n#endif

namespace block under #if (read chain) | A/One.cs#Run -> A/Two.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Run() { Helper(); } }
A/Two.cs: #if WINDOWS\nnamespace App.Web { partial class P { void Helper() {} } }\n#endif

partial part in a file with a parse error | A/One.cs#Run -> A/Two.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Run() { Helper(); } }
A/Two.cs: namespace App.Web; partial class P { void Helper() {} } class Torn { void T( }

partial base with a part under #if (read chain) | Web/D.cs#Run -> Web/PB2.cs#Helper
Web/D.cs: namespace App.Web; class D : PB { void Run() { Helper(); } }
Web/PB1.cs: namespace App.Web; partial class PB { }
Web/PB2.cs: namespace App.Web;\n#if WINDOWS\npartial class PB { protected void Helper() {} }\n#endif

nearer new method in a part under #if (read chain) | A/One.cs#Run -> A/Two.cs#Describe
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
A/One.cs: namespace App.Web; partial class P : B { void Run() { Describe(); } }
A/Two.cs: namespace App.Web;\n#if WINDOWS\npartial class P { new void Describe() {} }\n#endif

partial method declared in one part and implemented in another (read chain) | A/One.cs#Run -> A/Two.cs#Hook
A/One.cs: namespace App.Web; partial class P { partial void Hook(); void Run() { Hook(); } }
A/Two.cs: namespace App.Web; partial class P { partial void Hook() { } }

overloads taking the same count in 2 parts | A/One.cs#Run -> A/One.cs#F
A/One.cs: namespace App.Web; partial class P { void F(int a) {} void Run() { F(1); } }
A/Two.cs: namespace App.Web; partial class P { void F(string s) {} }

private method between the caller and the base (read chain) | Web/Chain.cs#Run -> Web/Chain.cs#Help
Web/Chain.cs: namespace App.Web; class A0 { protected void Help() {} } class B0 : A0 { private void Help() {} } class D0 : B0 { void Run() { Help(); } }

private field between the caller and the base (read chain) | Web/Field.cs#Run -> Web/Field.cs#Note
Web/Field.cs: namespace App.Web; class A1 { protected void Note() {} } class B1 : A1 { private System.Action Note; } class D1 : B1 { void Run() { Note(); } }

class declared in both arms of #if | Web/K.cs#Run -> Web/Dual.cs#FromDual
Web/Dual.cs: namespace App.Web;\n#if A\nclass Dual { protected void FromDual() {} }\n#else\nclass Dual { }\n#endif
Web/K.cs: namespace App.Web; class K : Dual { void Run() { FromDual(); } }

part whose file-scoped namespace is under #if | A/One.cs#Run -> A/Two.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Run() { Helper(); } }
A/Two.cs: #if WINDOWS\nnamespace App.Web;\npartial class P { void Helper() {} }\n#endif

caller in a part whose file-scoped namespace is under #if | A/Two.cs#Run -> A/One.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Helper() {} }
A/Two.cs: #if WINDOWS\nnamespace App.Web;\npartial class P { void Run() { Helper(); } }\n#endif

partial base whose file-scoped namespace is under #if | Web/D.cs#Run -> Web/PB2.cs#Helper
Web/D.cs: namespace App.Web; class D : PB { void Run() { Helper(); } }
Web/PB1.cs: namespace App.Web; partial class PB { }
Web/PB2.cs: #if WINDOWS\nnamespace App.Web;\npartial class PB { protected void Helper() {} }\n#endif

nearer new method in a part whose file-scoped namespace is under #if | A/One.cs#Run -> A/Two.cs#Describe
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
A/One.cs: namespace App.Web; partial class P : B { void Run() { Describe(); } }
A/Two.cs: #if WINDOWS\nnamespace App.Web;\npartial class P { new void Describe() {} }\n#endif

file-scoped namespace in each arm of #if | A/One.cs#Run -> A/Two.cs#Helper
A/One.cs: namespace App.Web; partial class P { void Run() { Helper(); } }
A/Two.cs: #if WINDOWS\nnamespace App.Web;\n#else\nnamespace App.Win;\n#endif\npartial class P { void Helper() {} }

partial class whose base a generated part declares | Pages/Counter.razor.cs#Run -> Shared/AppComponentBase.cs#ShowError
Pages/Counter.razor.cs: namespace App.Pages; public partial class Counter { void Run() { ShowError(); } }
Shared/AppComponentBase.cs: namespace App.Shared; public class AppComponentBase { protected void ShowError() {} }

base whose own base a generated part declares | Pages/Child.cs#Run -> Shared/AppComponentBase.cs#ShowError
Pages/Layout.razor.cs: namespace App.Pages; public partial class Layout { }
Pages/Child.cs: namespace App.Pages; class Child : Layout { void Run() { ShowError(); } }
Shared/AppComponentBase.cs: namespace App.Shared; public class AppComponentBase { protected void ShowError() {} }

static method of a nested class a global using static imports | Web/Aided.cs#Run -> Tools.cs#Assist
GlobalUsings.cs: global using static App.Tools.Outer.Helpers;
Tools.cs: namespace App.Tools; static class Outer { public static class Helpers { public static void Assist() {} } }
Web/Aided.cs: namespace App.Web; class Aided { void Run() { Assist(); } }

static method of a struct a global using static imports | Web/Aided.cs#Run -> Tools.cs#Assist
GlobalUsings.cs: global using static App.Tools.Helpers;
Tools.cs: namespace App.Tools; struct Helpers { public static void Assist() {} }
Web/Aided.cs: namespace App.Web; class Aided { void Run() { Assist(); } }

static method in a file that does not parse, which a global using static imports | Web/Aided.cs#Run -> Tools.cs#Assist
GlobalUsings.cs: global using static App.Tools.Helpers;
Tools.cs: namespace App.Tools; static class Helpers { public static void Assist() {} } class Torn { void T( }
Web/Aided.cs: namespace App.Web; class Aided { void Run() { Assist(); } }

local in a field's lambda named as a method (read chain) | Web/C.cs#Run -> Web/C.cs#Helper
Web/C.cs: namespace App.Web; class C { System.Action a = () => { var Helper = 1; }; void Helper() {} void Run() { Helper(); } }

property of another type named as a base method | Web/D5.cs#Run -> Web/B5.cs#Describe
Web/B5.cs: namespace App.Web; class B5 { protected void Describe() {} }
Web/D5.cs: namespace App.Web; class D5 : B5 { new int Describe { get; } void Run() { Describe(); } }

field of a delegate type declared in another file (read chain) | Web/E.cs#Run -> none
Web/Handler.cs: namespace App.Web; delegate void Notify();
Web/E.cs: namespace App.Web; class E : Logger { new Notify Write; void Run() { Write(); } }

base class name repeated in another project | P1/D.cs#Run -> P1/Journal.cs#Record
P1/D.cs: namespace App.Web; class D : Journal { void Run() { Record(); } }
P1/Journal.cs: namespace App; class Journal { protected void Record() {} }
P2/Journal.cs: namespace App.Web; class Journal { }

parameter of another method (read chain) | Web/C.cs#Run -> Web/C.cs#Helper
Web/C.cs: namespace App.Web; class C { void Helper() {} void Other(System.Action Helper) {} void Run() { Helper(); } }

local function in a nested block, call after it (read chain) | Web/C.cs#Run -> Web/C.cs#Helper
Web/C.cs: namespace App.Web; class C { void Helper() {} void Run() { { void Helper() {} } Helper(); } }

local function in the enclosing block, call before it | Web/C.cs#Run -> none
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
Web/C.cs: namespace App.Web; class C : B { void Run() { Describe(); void Describe() {} } }

local function in a block enclosing the call | Web/C.cs#Run -> none
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
Web/C.cs: namespace App.Web; class C : B { void Run() { void Describe() {} { System.Action a = () => Describe(); } } }

local function in a switch section, called in another | Web/C.cs#Run -> none
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
Other/X.cs: namespace Other; class X { void Describe() {} }
Web/C.cs: namespace App.Web; class C : B { void Run(int o) { switch (o) { case 1: void Describe() {} break; default: Describe(); break; } } }

local function under #if | Web/C.cs#Run -> none
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
Other/X.cs: namespace Other; class X { void Describe() {} }
Web/C.cs: namespace App.Web; class C : B { void Run() {\n#if A\nvoid Describe() {}\n#endif\nDescribe(); } }

field of another type named as a base method | Web/D6.cs#Run -> Web/B6.cs#Describe
Web/B6.cs: namespace App.Web; class B6 { protected void Describe() {} }
Web/D6.cs: namespace App.Web; class D6 : B6 { new int Describe; void Run() { Describe(); } }

private event between the caller and the base (read chain) | Web/Ev.cs#Run -> Web/Ev.cs#Note
Web/Ev.cs: namespace App.Web; class A2 { protected void Note() {} } class B2 : A2 { private event System.Action Note; } class D2 : B2 { void Run() { Note(); } }

nested delegate type named as a base method | Web/D7.cs#Run -> Web/B7.cs#Describe
Web/B7.cs: namespace App.Web; class B7 { protected void Describe() {} }
Web/D7.cs: namespace App.Web; class D7 : B7 { new delegate System.Action Describe(); void Run() { Describe(); } }

explicit interface property named as a base method | Web/D.cs#M -> Web/B.cs#Describe
Web/B.cs: namespace App.Web; class B { protected void Describe() {} }
Web/D.cs: namespace App.Web; interface I { System.Action Describe { get; } } class D : B, I { System.Action I.Describe => null; void M() { Describe(); } }

explicit interface event beside the class's own method | Web/D.cs#M -> Web/D.cs#Changed
Web/D.cs: namespace App.Web; interface I { event System.Action Changed; } class D : I { event System.Action I.Changed { add { } remove { } } void Changed() { } void M() { Changed(); } }
`;
  for (const block of cases.trim().split(/\n\s*\n/)) {
    const [head, ...files] = block.split(/\r?\n/);
    const [label, caller, target] = head.split(/ \| | -> /);
    const expected = target === "none" ? [] : [target];
    const sources = Object.fromEntries(files.map(line => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2).replace(/\\n/g, "\n")]));
    const { edges } = resolveAll({ ...shared, ...sources });
    const calls = (source: string) => edges.filter(edge => edge.source === source && edge.relation === "calls").map(edge => edge.target);
    assert.deepEqual(calls(caller), expected, label);
    assert.deepEqual(calls("Web/Plain.cs#Shut"), ["Other/Closer.cs#Close"], label);
  }
});

test("A C# call whose name the method also uses another way keeps the name lookup", async () => {
  await warmGenericGrammars(["c_sharp"]);
  // Each line is the rest of `class D`, whose base B declares `Describe`. Any use of `Describe` other than
  // as a bare call or after a dot leaves the call to the name lookup, whatever declares it. The last
  // 3 lines cost an edge: C# calls `B.Describe` there, and the name lookup finds it only when it is the one `Describe`.
  const lines = String.raw`
(System.Action Describe) : B { void M() { Describe(); } }
: B { void M(System.Action Describe) { Describe(); } }
: B { void M(params System.Action[] Describe) { Describe(); } }
: B { void M() { System.Action Describe = null; Describe(); } }
: B { void M() { System.Action a = null, Describe = null; Describe(); } }
: B { void M() { const int Describe = 1; Describe(); } }
: B { void M(System.IDisposable d) { using var Describe = d; Describe(); } }
: B { void M(System.Action a) { ref System.Action Describe = ref a; Describe(); } }
: B { void M() { System.Action<System.Action> a = Describe => Describe(); } }
: B { void M() { System.Action<System.Action> a = (System.Action Describe) => Describe(); } }
: B { void M() { System.Action<System.Action> a = delegate (System.Action Describe) { Describe(); }; } }
: B { void M() { void L(System.Action Describe) { Describe(); } } }
: B { void M(System.Action[] xs) { foreach (var Describe in xs) Describe(); } }
: B { void M((System.Action, int)[] xs) { foreach (var (Describe, n) in xs) Describe(); } }
: B { void M() { for (System.Action Describe = null; ;) Describe(); } }
: B { void M(System.IDisposable d) { using (var Describe = d) Describe(); } }
: B { void M() { try { } catch (System.Exception Describe) { Describe(); } } }
: B { void M() { try { } catch (System.Exception e) when (e.Data is System.Action Describe) { Describe(); } } }
: B { void M(object o) { if (o is not System.Action Describe) return; Describe(); } }
: B { void M() { if (!Try(out var Describe)) return; Describe(); } }
: B { void M() { Pass(out System.Action Describe); Describe(); } }
: B { void M(object o) { if (o is Box { Handler: var Describe }) Describe(); } }
: B { void M((System.Action, int) o) { if (o is (var Describe, var n)) Describe(); } }
: B { object M(object o) => o is Box { Handler: var Describe } ? Describe() : null; }
: B { void M(object o) { while (o is System.Action Describe) Describe(); } }
: B { void M(object o) { switch (o) { case System.Action Describe when Describe != null: Describe(); break; } } }
: B { void M(object o) { switch (o) { case Box { Handler: var Describe }: Describe(); break; } } }
: B { int M(object o) => o switch { System.Func<int> Describe => Describe(), _ => 0 }; }
: B { void M(object o) { switch (o is System.Action Describe ? 1 : 0) { } Describe(); } }
: B { void M(int o) { switch (o) { case 1: System.Action Describe = null; break; default: Describe(); break; } } }
: B { void M() { Label: System.Action Describe = null; Describe(); } }
: B { void M(object o) { foreach (var x in o is System.Action[] Describe ? Describe : null) { Describe(); } } }
: B { void M() { var (Describe, n) = (Act, 1); Describe(); } }
: B { void M() { (var Describe, var n) = (Act, 1); Describe(); } }
: B { object M(System.Action[] xs) => from Describe in xs select Describe(); }
: B { object M(System.Action[] xs) => from System.Action Describe in xs select Describe(); }
: B { object M() => from Describe in Describe() select Describe; }
: B { object M(int[] xs) => from x in xs let Describe = Describe() select Describe; }
: B { object M(int[] xs) => from x in xs join Describe in Describe() on x equals Describe select x; }
: B { object M(int[] xs) => from x in xs select Describe() into Describe select Describe; }
: B { object M(int[] xs) => from Describe in xs select 1 into y select Describe(); }
: B { object M(object[] xs) => from Describe i in xs select Describe(); }
: B { new int[] Describe; object M() => from x in Describe select Describe(); }
: B { void M() { System.Action \u0044escribe = null; Describe(); } }
: B { void M(System.Action \U00000044escribe) { Describe(); } }
: B { void M() { System.Action @Describe = null; Describe(); } }
: B { void M(object o) { switch (o) { case int n when Try(out var Describe): Describe(); break; } } }
: B { void M() { { System.Action Describe = null; } Describe(); } }
: B { void M() { Log(nameof(Describe)); Describe(); } }
: B { void M() { Run(Describe); Describe(); } }`;
  const call = (rest: string, unrelated: boolean) => resolveAll({
    "Web/B.cs": "namespace App.Web; class B { protected void Describe() {} }",
    ...unrelated ? { "Other/X.cs": "namespace Other; class X { void Describe() {} }" } : {},
    "Web/D.cs": `namespace App.Web; class D ${rest}`,
  }).edges.filter(e => e.source === "Web/D.cs#M" && e.relation === "calls").map(e => e.target);
  // Control: without another use, the walk links the base method even beside an unrelated one.
  assert.deepEqual(call(": B { void M() { Describe(); } }", true), ["Web/B.cs#Describe"]);
  for (const rest of lines.trim().split("\n")) {
    // The class is read (a file that does not parse is not), so only the use of the name keeps the lookup.
    assert.ok(extractGeneric("Web/D.cs", `namespace App.Web; class D ${rest}`, "c_sharp").rawEdges.some(e => e.csharpClass), rest);
    assert.deepEqual(call(rest, true), [], rest);
    assert.deepEqual(call(rest, false), ["Web/B.cs#Describe"], rest);
  }
});

test("A C# call that overloads on the chain or 2 same-named bases leave open stays unresolved", async () => {
  await warmGenericGrammars(["c_sharp"]);
  const answers = (sources: Record<string, string>) => {
    resolveAll(sources);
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

test("C# resolution gives up a name lookup edge only on positive evidence, and each kind occurs", t => {
  t.diagnostic(JSON.stringify(seen));
  for (const [kind, count] of Object.entries(seen)) assert.ok(count > 0, kind);
});
