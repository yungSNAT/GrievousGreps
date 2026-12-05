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
      class Several { protected string Describe(string value) => value; }`,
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
  const targets = (source: string) => {
    const id = `Derived.cs#${source}`;
    assert.ok(nodes.some(node => node.id === id), id);
    return edges.filter(edge => edge.source === id && edge.relation === "calls").map(edge => edge.target);
  };
  for (const name of ["Render", "ViaBlock", "Child"]) {
    assert.deepEqual(targets(name), ["Base.cs#Describe"], name);
  }
  assert.deepEqual(targets("AsyncRender"), ["Async.cs#Describe"]);
  assert.deepEqual(targets("StaticHelper"), ["Base.cs#Shared"]);
  assert.deepEqual(targets("WithDefault"), ["Base.cs#Optional"]);
  assert.deepEqual(targets("WithMany"), ["Base.cs#Many"]);
  assert.deepEqual(targets("VariadicCaller"), ["Base.cs#Describe"]);
  for (const name of ["Tuple", "ForeachTuple", "Foreach", "Lambda", "Explicit", "FromProperty", "FromEvent", "FromGeneric"]) {
    assert.ok(!targets(name).includes("Base.cs#Describe"), name);
  }
  for (const name of ["Overloaded", "Local", "Private", "Unknown", "WrongArity", "Partial", "Ambiguous", "Delegate"]) {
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
});
