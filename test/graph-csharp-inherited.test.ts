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
      class Derived<T> : Base<T, string> {
        string Render(string value) => Describe(value);
        string ViaBlock(string value) { return Describe(value); }
        string Overloaded(string value) => Format(value);
        string Local(System.Func<string, string> Describe) => Describe("");
        string Private() => Secret();
        string StaticHelper() => Shared();
        string WithDefault() => Optional();
        string WithMany() => Many("first", "second");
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
  for (const name of ["Overloaded", "Local", "Private", "Unknown", "WrongArity", "Partial", "Ambiguous", "Delegate"]) {
    assert.deepEqual(targets(name), [], name);
  }
});
