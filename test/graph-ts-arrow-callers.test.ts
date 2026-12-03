/**
 * TypeScript calls held in functions that are values. A class field holding a function
 * (`request = (…) => …`) is a method of the class, so the calls in it have that method as
 * their caller. A module's `const O = { a, b: c }` is a namespace: `O.b()` calls what `c` names
 * where O is declared, through any import of O.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFile } from "../src/graph/extract.js";
import { resolveEdges } from "../src/graph/resolve.js";
import { warmDepthGrammars } from "../src/graph/depth-parser.js";

await warmDepthGrammars(["typescript", "tsx"]);

const FILES: Record<string, string> = {
  "src/url.ts": `export const mergePath = (a: string, b: string) => a + b;
export function verify(t: string) {
  return t.length > 0;
}
export function sign(t: string) {
  return t;
}
`,
  "src/index.ts": `import { verify, sign as signToken } from "./url";
function decode(t: string) {
  return t;
}
export const Jwt = { verify, sign: signToken, decode, inline: (t: string) => t };
export let Mutable = { verify };
`,
  "src/base.ts": `import { mergePath } from "./url";
function compute() {
  return "/";
}
export class Base {
  path = compute();
  request = (input: string) => {
    return mergePath("/", input);
  };
  #route = function (p: string) {
    return mergePath("/r", p);
  };
  fetch(p: string) {
    return this.request(p) + this.#route(p);
  }
}
`,
  "src/jwt.ts": `import { Jwt, Mutable } from "./index";
import { verify } from "./url";
export const jwt = (secret: string) => {
  return async function check(token: string) {
    return Jwt.verify(token) && Jwt.sign(secret) && Jwt.decode(token);
  };
};
export function other(t: string) {
  return Jwt.inline(t) + Jwt.missing(t) + Mutable.verify(t);
}
export const outer = () => () => verify("x");
const once = (() => verify("y"))();
`,
  "src/barrel.ts": `export * from "./index";
`,
  "src/star.ts": `import { Jwt as J } from "./barrel";
export function viaStar(t: string) {
  return J.verify(t);
}
`,
  "src/view.tsx": `import { mergePath } from "./url";
export class View {
  render = () => <a href={mergePath("/", "v")} />;
}
`,
};

function calls(source: string): string[] {
  const extracted = Object.entries(FILES).map(([path, text]) => extractFile(path, text, path.endsWith(".tsx") ? "tsx" : "typescript"));
  return resolveEdges(extracted.flatMap((x) => x.nodes), extracted.flatMap((x) => x.rawEdges))
    .filter((e) => e.source === source && e.relation === "calls")
    .map((e) => e.target)
    .sort();
}

test("a call in a class field's arrow function has the field as its caller", () => {
  assert.deepEqual(calls("src/base.ts#Base.request"), ["src/url.ts#mergePath"]);
  assert.deepEqual(calls("src/base.ts#Base.#route"), ["src/url.ts#mergePath"]);
});

test("a call in a TSX class field's arrow function has the field as its caller", () => {
  assert.deepEqual(calls("src/view.tsx#View.render"), ["src/url.ts#mergePath"]);
});

test("a call through this reaches a class field holding a function", () => {
  assert.deepEqual(calls("src/base.ts#Base.fetch"), ["src/base.ts#Base.#route", "src/base.ts#Base.request"]);
});

test("a class field holding a value, not a function, leaves its call with the class", () => {
  assert.deepEqual(calls("src/base.ts#Base"), ["src/base.ts#compute"]);
});

test("a call through an imported const object reaches the function each key holds", () => {
  assert.deepEqual(calls("src/jwt.ts#jwt"), ["src/index.ts#decode", "src/url.ts#sign", "src/url.ts#verify"]);
});

test("a const object is followed through a star re-export", () => {
  assert.deepEqual(calls("src/star.ts#viaStar"), ["src/url.ts#verify"]);
});

test("an object key holding an inline function, a missing key or a let object reaches nothing", () => {
  assert.deepEqual(calls("src/jwt.ts#other"), []);
});

test("a nested arrow's call belongs to the outer const, an immediately invoked arrow's to the file", () => {
  assert.deepEqual(calls("src/jwt.ts#outer"), ["src/url.ts#verify"]);
  assert.deepEqual(calls("src/jwt.ts"), ["src/url.ts#verify"]);
});
