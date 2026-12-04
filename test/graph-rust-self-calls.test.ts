/**
 * Rust `self.name(...)` inside an impl block. Rust resolves a method call on `self` through the
 * type the impl is for: its own impl blocks first, then the traits it implements (a trait's default
 * method included). So a `self.f()` call in `impl Tr for T` or `impl T` reaches `f` defined in an
 * impl of `T`, or in `Tr` when no impl of `T` defines it, and never a namesake on another type.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { resolveEdges } from "../src/graph/resolve.js";

await warmGenericGrammars(["rust"]);

function rustCalls(files: Record<string, string>, source: string): string[] {
  const extracted = Object.entries(files).map(([path, text]) => extractGeneric(path, text, "rust"));
  return resolveEdges(extracted.flatMap((x) => x.nodes), extracted.flatMap((x) => x.rawEdges))
    .filter((e) => e.source === source && e.relation === "calls")
    .map((e) => e.target)
    .sort();
}

const READER = `pub trait Reader {
    fn take_str(&mut self) -> u8;
    fn take_char(&mut self) -> u8;
    fn take_word(&mut self) -> u8;
    fn skip(&mut self) -> u8 {
        self.take_char()
    }
    fn rest(&mut self) -> u8 {
        0
    }
}
`;

const PARSER = `use crate::other::Other;
use crate::reader::Reader;

pub struct Parser<R> {
    n: u8,
    inner: R,
}

impl<'a, R: Clone> Reader for &'a mut Parser<R> {
    fn take_str(&mut self) -> u8 {
        self.n
    }
    fn take_char(&mut self) -> u8 {
        self.take_str()
    }
    fn take_word(&mut self) -> u8 {
        self.take_str() + self.rest()
    }
}

impl<R> Parser<R> {
    fn is_open(&self) -> bool {
        self.n > 0
    }
    fn start(&self) -> bool {
        self.is_open()
    }
    fn check(&self) -> bool {
        let take_str = |x: u8| x;
        take_str(1) == 0
    }
    fn compare(&self, o: &mut Other) -> u8 {
        o.take_str()
    }
}
`;

// Another type with the same method names, in another file.
const OTHER = `use crate::reader::Reader;

pub struct Other;

impl Reader for Other {
    fn take_str(&mut self) -> u8 {
        1
    }
    fn take_char(&mut self) -> u8 {
        2
    }
    fn take_word(&mut self) -> u8 {
        3
    }
}

impl Other {
    fn is_open(&self) -> bool {
        false
    }
}
`;

// Two impls of one type in one file, and a type with an inherent namesake of a trait method.
const VALUE = `use crate::reader::Reader;

pub struct Value;

impl Reader for Value {
    fn take_str(&mut self) -> u8 {
        1
    }
    fn take_char(&mut self) -> u8 {
        self.take_str()
    }
    fn take_word(&mut self) -> u8 {
        0
    }
}

impl<'a> Reader for &'a Value {
    fn take_str(&mut self) -> u8 {
        2
    }
    fn take_char(&mut self) -> u8 {
        self.take_str()
    }
    fn take_word(&mut self) -> u8 {
        self.take_char()
    }
}

pub struct Cell;

impl Cell {
    fn take_str(&mut self) -> u8 {
        0
    }
}

impl Reader for Cell {
    fn take_str(&mut self) -> u8 {
        1
    }
    fn take_char(&mut self) -> u8 {
        self.take_str()
    }
    fn take_word(&mut self) -> u8 {
        0
    }
}
`;

const FILES = { "src/reader.rs": READER, "src/parser.rs": PARSER, "src/other.rs": OTHER, "src/value.rs": VALUE };

test("a Rust self.method() in a trait impl reaches the sibling method of the same impl", () => {
  assert.deepEqual(rustCalls(FILES, "src/parser.rs#take_char"), ["src/parser.rs#take_str"]);
});

test("a Rust self.method() in a trait impl reaches the trait's default method when the impl omits it", () => {
  assert.deepEqual(rustCalls(FILES, "src/parser.rs#take_word"), ["src/parser.rs#take_str", "src/reader.rs#rest"]);
});

test("a Rust self.method() in an inherent impl reaches the type's own method", () => {
  assert.deepEqual(rustCalls(FILES, "src/parser.rs#start"), ["src/parser.rs#is_open"]);
});

test("a Rust self.method() in a trait's default method reaches the trait's declaration", () => {
  assert.deepEqual(rustCalls(FILES, "src/reader.rs#skip"), ["src/reader.rs#take_char"]);
});

test("a local closure named like a method of the impl is not that method", () => {
  assert.deepEqual(rustCalls(FILES, "src/parser.rs#check"), []);
});

test("a method call on another type's value reaches that type's method, not the impl's namesake", () => {
  assert.deepEqual(rustCalls(FILES, "src/parser.rs#compare"), ["src/other.rs#take_str"]);
});

test("a Rust self.method() reaches its own impl block's method when another impl of the type in the file has one too", () => {
  assert.deepEqual(rustCalls(FILES, "src/value.rs#take_char"), ["src/value.rs#take_str"]);
  assert.deepEqual(rustCalls(FILES, "src/value.rs#take_char~2"), ["src/value.rs#take_str~2"]);
  assert.deepEqual(rustCalls(FILES, "src/value.rs#take_word~2"), ["src/value.rs#take_char~2"]);
});

test("a Rust self.method() in a trait impl is not taken to be its block's own when an inherent impl defines it", () => {
  assert.deepEqual(rustCalls(FILES, "src/value.rs#take_char~3"), []);
});

const MEASURE = `pub trait Measure {
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool;
}

impl Measure for Bag {
    fn len(&self) -> usize {
        1
    }
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl Measure for &Bag {
    fn len(&self) -> usize {
        2
    }
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
`;

const BAG = `pub struct Bag(Vec<u8>);
`;
const BAG_LEN = `${BAG}
impl Bag {
    pub fn len(&self) -> usize {
        self.0.len()
    }
}
`;

test("a trait impl's self.method() takes its own block's when every impl of the type is a trait impl in the file", () => {
  const files = { "src/measure.rs": MEASURE, "src/bag.rs": BAG };
  assert.deepEqual(rustCalls(files, "src/measure.rs#is_empty~2"), ["src/measure.rs#len~2"]);
  assert.deepEqual(rustCalls(files, "src/measure.rs#is_empty~3"), ["src/measure.rs#len~3"]);
});

test("a trait impl's self.method() is not its block's own when the type's inherent impl in another file defines it", () => {
  const files = { "src/measure.rs": MEASURE, "src/bag.rs": BAG_LEN };
  assert.deepEqual(rustCalls(files, "src/measure.rs#is_empty~2"), []);
  assert.deepEqual(rustCalls(files, "src/measure.rs#is_empty~3"), []);
});

const GAUGE = `pub trait Gauge {
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool;
}

impl Gauge for Pail {
    fn len(&self) -> usize {
        1
    }
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
`;
const PAIL = `pub struct Pail(Vec<u8>);
`;
const PAIL_LEN = `${PAIL}
impl Pail {
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn size(&self) -> usize {
        self.len()
    }
}
`;
// The same method names on another type.
const BUCKET = `pub struct Bucket;

impl Bucket {
    pub fn len(&self) -> usize {
        0
    }
}
`;

test("a trait impl's self.method() is not its own when the type's inherent impl in another file may define it", () => {
  assert.deepEqual(rustCalls({ "src/gauge.rs": GAUGE, "src/pail.rs": PAIL_LEN }, "src/gauge.rs#is_empty~2"), []);
});

test("a trait impl's self.method() still takes its own when no other file has the type's method", () => {
  assert.deepEqual(rustCalls({ "src/gauge.rs": GAUGE, "src/pail.rs": PAIL }, "src/gauge.rs#is_empty~2"), ["src/gauge.rs#len~2"]);
  assert.deepEqual(rustCalls({ "src/gauge.rs": GAUGE, "src/pail.rs": PAIL, "src/bucket.rs": BUCKET }, "src/gauge.rs#is_empty~2"), ["src/gauge.rs#len~2"]);
});

test("an inherent impl's self.method() in the type's own file is unchanged by a trait impl elsewhere", () => {
  assert.deepEqual(rustCalls({ "src/gauge.rs": GAUGE, "src/pail.rs": PAIL_LEN }, "src/pail.rs#size"), ["src/pail.rs#len"]);
});
