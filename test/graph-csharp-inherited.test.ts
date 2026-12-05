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
      }
      class Base<T> { protected string Describe(string value) => value; }`,
    "Other.cs": `namespace Elsewhere {
      class Base<T, V> { protected string Describe(string value) => value; }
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
      class WithExplicit : Base<int, string>, IDescribe { string IDescribe.Describe(string value) => value; string FromExplicit(string v) => Describe(v); }`,
    "Primary.cs": `namespace Example;
      class Primary(System.Func<string, string> Describe) : Base<int, string> { string FromPrimary(string v) => Describe(v); }`,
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
        string Explicit(Derived<T> other, string value) => other.Describe(value);
        void Store(ref string slot, string v) => Assign(ref slot, v);
        object FromQuery(System.Func<string, string>[] fs) => from Describe in fs select Describe("");
        object FromLet(System.Func<string, string>[] fs) => from f in fs let Describe = f select Describe("");
        object FromJoin(System.Func<string, string>[] fs) => from f in fs join Describe in fs on f equals Describe select Describe("");
        string FromRecursive(object o) => o is Handler { } Describe ? Describe("") : "";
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
  const base = nodes.find(node => node.path === "Base.cs" && node.kind === "class")!.id;
  assert.deepEqual(targets(only("Derived.cs", "Derived", "class"), "extends"), [base]);
  assert.deepEqual(targets("Split/One.cs#Split", "extends"), [base]);
  assert.deepEqual(targets("Split/Two.cs#Split", "extends"), []);
  for (const name of ["Tuple", "ForeachTuple", "Foreach", "Lambda", "Explicit", "FromProperty", "FromEvent"]) {
    assert.ok(!targets(name).includes("Base.cs#Describe"), name);
  }
  for (const name of [
    "Overloaded", "Local", "Private", "Unknown", "WrongArity", "Ambiguous", "Delegate",
    "FromQuery", "FromLet", "FromJoin", "FromRecursive",
  ]) {
    assert.deepEqual(targets(name), [], name);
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
  ]) assert.equal(shapes(source)[0].base, undefined, source);
  const lexical = extract("using static App.Helper; namespace App; class C : B { void M() { F(); } }");
  assert.ok(lexical.some(e => e.name === "F"));
  assert.ok(!lexical.some(e => e.name === "F" && e.recvType));
  const qualified = extract("namespace App; class C : B { void M(C o) { o.F(); } }");
  assert.ok(qualified.some(e => e.name === "F" && !e.viaMember));
});
