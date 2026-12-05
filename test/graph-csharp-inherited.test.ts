import assert from "node:assert/strict";
import { test } from "node:test";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { resolveEdges } from "../src/graph/resolve.js";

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
  const parts = Object.entries(sources).map(([path, source]) => extractGeneric(path, source, "c_sharp"));
  const nodes = parts.flatMap(part => part.nodes);
  const edges = resolveEdges(nodes, parts.flatMap(part => part.rawEdges));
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
  for (const id of ["Cycle.cs#Loop", "Cycle.cs#Me", "Primary.cs#FromPrimary", "Explicit.cs#FromExplicit"]) {
    assert.deepEqual(targets(id), [], id);
  }
  // Positive controls: these classes parse and walk (`Label` is ambiguous by name alone).
  assert.deepEqual(targets("Primary.cs#PrimaryControl"), ["Base.cs#Label"]);
  assert.deepEqual(targets("Explicit.cs#ExplicitControl"), ["Base.cs#Label"]);
  // A base with no matching arity, or a key 2 projects declare, is not read: the name lookup decides,
  // and here it takes this file's one `Describe` method.
  for (const name of ["WrongArity", "Ambiguous"]) {
    assert.deepEqual(targets(name), [only("Derived.cs", "Describe")], name);
  }
  // A call with an explicit receiver keeps the name lookup; the inheritance walk would drop it.
  assert.deepEqual(targets("Explicit"), ["Derived.cs#Unknown"]);
  const base = nodes.find(node => node.path === "Base.cs" && node.kind === "class")!.id;
  assert.deepEqual(targets(only("Derived.cs", "Derived", "class"), "extends"), [base]);
  assert.deepEqual(targets("Split/One.cs#Split", "extends"), [base]);
  assert.deepEqual(targets("Split/Two.cs#Split", "extends"), []);
  for (const name of ["Tuple", "ForeachTuple", "Foreach", "Lambda", "FromProperty", "FromEvent", "FromDesignation"]) {
    assert.ok(!targets(name).includes("Base.cs#Describe"), name);
  }
  for (const name of [
    "Overloaded", "Local", "Private", "Unknown", "Delegate",
    "FromQuery", "FromLet", "FromJoin", "FromRecursive",
  ]) {
    assert.deepEqual(targets(name), [], name);
  }
});

test("C# calls keep the name lookup where the walk cannot read the chain, and only there", async () => {
  await warmGenericGrammars(["c_sharp"]);
  // Every graph holds one `Close`, which the name lookup alone would link from `Plain`, whose chain is read.
  const shared = {
    "Other/Closer.cs": "namespace App.Other { class Closer { public void Close() {} } }",
    "Web/Logger.cs": "namespace App.Web; class Logger { protected void Write(string m) {} }",
    "Web/Plain.cs": "namespace App.Web; class Plain : Logger { void Shut() { Close(); } }",
  };
  const cases: Array<[string, Record<string, string>, string, string]> = [
    ["base through a using", {
      "Core/Service.cs": "namespace App.Core { public class Service { protected void FromUsing() {} } }",
      "Web/Svc.cs": "using App.Core;\nnamespace App.Web { class Svc : Service { void Run() { FromUsing(); } } }",
    }, "Web/Svc.cs#Run", "Core/Service.cs#FromUsing"],
    ["base in a parent namespace", {
      "Root.cs": "namespace App { class Root { protected void FromParent() {} } }",
      "Web/Child.cs": "namespace App.Web { class Child : Root { void Run() { FromParent(); } } }",
    }, "Web/Child.cs#Run", "Root.cs#FromParent"],
    ["qualified base", {
      "Core/Service.cs": "namespace App.Core { public class Service { protected void FromQualified() {} } }",
      "Web/Q.cs": "namespace App.Web; class Q : App.Core.Service { void Run() { FromQualified(); } }",
    }, "Web/Q.cs#Run", "Core/Service.cs#FromQualified"],
    ["base in a file with a parse error", {
      "Web/Faulty.cs": "namespace App.Web; class Faulty { protected void FromFaulty() {} } class Torn { void T( }",
      "Web/User.cs": "namespace App.Web; class User : Faulty { void Run() { FromFaulty(); } }",
    }, "Web/User.cs#Run", "Web/Faulty.cs#FromFaulty"],
    ["partial class with parts in 2 folders", {
      "A/Wide.cs": "namespace App.Web; partial class Wide { void Run() { FromOtherPart(); } }",
      "B/Wide.cs": "namespace App.Web; partial class Wide { void FromOtherPart() {} }",
    }, "A/Wide.cs#Run", "B/Wide.cs#FromOtherPart"],
    ["partial base with parts in 2 folders", {
      "A/Wide.cs": "namespace App.Web; partial class Wide { }",
      "B/Wide.cs": "namespace App.Web; partial class Wide { protected void FromWideBase() {} }",
      "Web/Narrow.cs": "namespace App.Web; class Narrow : Wide { void Run() { FromWideBase(); } }",
    }, "Web/Narrow.cs#Run", "B/Wide.cs#FromWideBase"],
    ["base key declared twice", {
      "P1/Twin.cs": "namespace App.Web; class Twin { protected void FromTwin() {} }",
      "P2/Twin.cs": "namespace App.Web; class Twin { }",
      "Web/Kid.cs": "namespace App.Web; class Kid : Twin { void Run() { FromTwin(); } }",
    }, "Web/Kid.cs#Run", "P1/Twin.cs#FromTwin"],
    ["no overload taking that many arguments", {
      "Web/Odd.cs": "namespace App.Web; class Odd : Logger { void Pair(int a, int b) {} void Run() { Pair(1); } }",
    }, "Web/Odd.cs#Run", "Web/Odd.cs#Pair"],
    ["static method a global using static may import", {
      "GlobalUsings.cs": "global using static App.Tools.Helpers;",
      "Tools.cs": "namespace App.Tools; static class Helpers { public static void Assist() {} }",
      "Web/Aided.cs": "namespace App.Web; class Aided : Logger { void Run() { Assist(); } }",
    }, "Web/Aided.cs#Run", "Tools.cs#Assist"],
    // The chain is read in these, so the walk itself finds the method.
    ["internal base method", {
      "Web/Inner.cs": "namespace App.Web; class Holder { internal void Help() {} } class Helped : Holder { void Run() { Help(); } }",
    }, "Web/Inner.cs#Run", "Web/Inner.cs#Help"],
    ["private protected base method", {
      "Web/Guarded.cs": "namespace App.Web; class Guard { private protected void Check() {} } class Guarded : Guard { void Run() { Check(); } }",
    }, "Web/Guarded.cs#Run", "Web/Guarded.cs#Check"],
    ["alias that does not name the base", {
      "Web/Aliased.cs": "using Json = System.Text.Json.JsonSerializer;\nnamespace App.Web; class Aliased : Logger { void Run() { Write(\"\"); } }",
    }, "Web/Aliased.cs#Run", "Web/Logger.cs#Write"],
    ["own overload with another argument count", {
      "Web/Special.cs": "namespace App.Web; class Special : Logger { void Write(string m, int level) {} void Run() { Write(\"x\"); } }",
    }, "Web/Special.cs#Run", "Web/Logger.cs#Write"],
  ];
  for (const [label, sources, caller, target] of cases) {
    const parts = Object.entries({ ...shared, ...sources }).map(([path, source]) => extractGeneric(path, source, "c_sharp"));
    const edges = resolveEdges(parts.flatMap(part => part.nodes), parts.flatMap(part => part.rawEdges));
    const calls = (source: string) => edges.filter(edge => edge.source === source && edge.relation === "calls").map(edge => edge.target);
    assert.deepEqual(calls(caller), [target], label);
    assert.deepEqual(calls("Web/Plain.cs#Shut"), [], label);
  }
});

test("C# class indexing respects the namespace and supported base syntax", async () => {
  await warmGenericGrammars(["c_sharp"]);
  const extract = (source: string) => extractGeneric("Input.cs", source, "c_sharp").rawEdges;
  const shapes = (source: string) => extract(source).flatMap(e => e.csharpClass ? [e.csharpClass] : []);
  assert.deepEqual(shapes("class Broken {"), []);
  const nested = shapes("namespace App { class Outer { class Inner {} } class Marker; }");
  assert.deepEqual(nested.map(c => c.key).sort(), ["App.Marker`0", "App.Outer`0"]);
  for (const source of [
    "using Alias = App.Base; namespace App; class C : Alias {}",
    "namespace App; class C : global::App.Base<string> {}",
    "namespace App; class C : Base<> {}",
  ]) assert.equal(shapes(source)[0].base, null, source);
  assert.equal(shapes("namespace App; class C {}")[0].base, undefined);
  // An alias that does not name the base leaves it readable.
  assert.equal(shapes("using Json = System.Text.Json.JsonSerializer; namespace App; class C : Base {}")[0].base, "App.Base`0");
  const lexical = extract("using static App.Helper; namespace App; class C : B { void M() { F(); } }");
  assert.ok(lexical.some(e => e.name === "F"));
  assert.ok(!lexical.some(e => e.name === "F" && e.recvType));
  const qualified = extract("namespace App; class C : B { void M(C o) { o.F(); } }");
  assert.ok(qualified.some(e => e.name === "F" && !e.viaMember));
});
