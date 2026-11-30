/**
 * A bare call name that matches one definition somewhere else in the repository is not
 * evidence that the call reaches it. Measured on rich and ripgrep (26 November 2026), the
 * Python bare-name fallback was right 0 of 12 (builtin `open()`, local aliases) and the Rust
 * method-form fallback 1 of 10 (`.clone()`, `.as_ref()`, `.and_then()` on untyped receivers).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFile } from "../src/graph/extract.js";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { resolveEdges } from "../src/graph/resolve.js";
import { warmDepthGrammars } from "../src/graph/depth-parser.js";

await warmDepthGrammars(["python"]);
await warmGenericGrammars(["rust"]);

function pythonCalls(files: Record<string, string>, source: string): string[] {
  const extracted = Object.entries(files).map(([path, text]) => extractFile(path, text, "python"));
  return resolveEdges(extracted.flatMap((x) => x.nodes), extracted.flatMap((x) => x.rawEdges))
    .filter((e) => e.source === source && e.relation === "calls")
    .map((e) => e.target)
    .sort();
}

/** The calls `source` makes, each with its confidence when `graded`. */
function rustCalls(files: Record<string, string>, source: string, graded = false): string[] {
  const extracted = Object.entries(files).map(([path, text]) => extractGeneric(path, text, "rust"));
  return resolveEdges(extracted.flatMap((x) => x.nodes), extracted.flatMap((x) => x.rawEdges))
    .filter((e) => e.source === source && e.relation === "calls")
    .map((e) => (graded ? `${e.target} ${e.confidence}` : e.target))
    .sort();
}

const PYTHON = {
  "pkg/progress.py": "def open(file, mode='r'):\n    return file\n",
  "pkg/cells.py": "def _cell_len(text):\n    return len(text)\n\ndef cell_len(text):\n    return _cell_len(text)\n",
  "pkg/stars.py": "def starred():\n    return 1\n\nclass Starred:\n    pass\n",
  "pkg/widgets.py": "class Widget:\n    pass\n",
  "app/use.py": `from pkg.cells import cell_len
from pkg.stars import *

def save(path):
    with open(path) as handle:
        return handle

def length(text):
    _cell_len = cell_len
    return _cell_len(text)

def build():
    return Widget()

def via_star():
    Starred()
    return starred()

def local():
    return helper()

def helper():
    return 1
`,
};

test("a Python builtin call does not link to a repository function of the same name", () => {
  assert.deepEqual(pythonCalls(PYTHON, "app/use.py#save"), []);
});

test("a Python call through a local alias does not link to another file's function of that name", () => {
  assert.deepEqual(pythonCalls(PYTHON, "app/use.py#length"), []);
});

test("a Python class the file neither defines nor imports is not a constructor target", () => {
  assert.deepEqual(pythonCalls(PYTHON, "app/use.py#build"), []);
});

test("a Python star import and a same-file definition still resolve", () => {
  assert.deepEqual(pythonCalls(PYTHON, "app/use.py#via_star"), ["pkg/stars.py#Starred", "pkg/stars.py#starred"]);
  assert.deepEqual(pythonCalls(PYTHON, "app/use.py#local"), ["app/use.py#helper"]);
});

const RUST = {
  "src/error.rs": "pub struct Error;\n\nimpl Error {\n    pub fn duplicate(&self) -> Error {\n        Error\n    }\n}\n",
  "src/parse.rs": "pub fn parse_low_raw() -> u8 {\n    1\n}\n",
  "src/run.rs": `pub fn run() -> u8 {
    let value = make();
    value.duplicate();
    parse_low_raw()
}
`,
};

test("a Rust method call on an untyped receiver does not link to the one repository method of that name", () => {
  assert.deepEqual(rustCalls(RUST, "src/run.rs#run"), ["src/parse.rs#parse_low_raw"]);
});

test("a Rust method call on a field of no known type does not link by name either", () => {
  const files = { ...RUST, "src/run.rs": "pub struct Run { inner: Thing }\n\nimpl Run {\n    pub fn go(&self) {\n        self.inner.config.duplicate();\n    }\n}\n" };
  assert.deepEqual(rustCalls(files, "src/run.rs#go"), []);
});

function pythonEdges(files: Record<string, string>, source: string): string[] {
  const extracted = Object.entries(files).map(([path, text]) => extractFile(path, text, "python"));
  return resolveEdges(extracted.flatMap((x) => x.nodes), extracted.flatMap((x) => x.rawEdges))
    .filter((e) => e.source === source && e.relation === "calls")
    .map((e) => `${e.target} ${e.confidence}`)
    .sort();
}

const SHADOWED = {
  "pkg/stars.py": "def starred():\n    return 1\n",
  "pkg/other.py": "def starred():\n    return 2\n",
  "app/use.py": `from pkg.stars import *

def param(starred):
    return starred()

def alias(x):
    starred = x
    return starred()

def outer(x):
    starred = x
    def inner():
        return starred()
    return inner

def plain():
    return starred()
`,
};

test("a star-imported name a parameter, local or enclosing def rebinds is not followed into the star", () => {
  for (const fn of ["param", "alias", "outer.inner"]) assert.deepEqual(pythonCalls(SHADOWED, `app/use.py#${fn}`), [], fn);
  assert.deepEqual(pythonEdges(SHADOWED, "app/use.py#plain"), ["pkg/stars.py#starred extracted"]);
});

test("a star-imported name the module rebinds is not followed into the star", () => {
  const files = { ...SHADOWED, "app/use.py": "from pkg.stars import *\n\nstarred = len\n\ndef g():\n    return starred()\n" };
  assert.deepEqual(pythonCalls(files, "app/use.py#g"), []);
});

test("a Python name the file defines twice does not resolve to the top-level one", () => {
  const files = { "app/use.py": "def helper():\n    return 1\n\ndef outer():\n    def helper():\n        return 2\n    return helper()\n" };
  assert.deepEqual(pythonCalls(files, "app/use.py#outer"), []);
});

test("a Rust method call on an untyped receiver links to the file's one method of that name only as inferred", () => {
  // `n.clone()` clones a String; the file's own `clone` is Config's, from its Clone impl.
  const files = {
    "src/config.rs": `pub struct Config {
    name: String,
}

impl Clone for Config {
    fn clone(&self) -> Config {
        Config { name: String::new() }
    }
}

pub fn names(list: &[String]) -> Vec<String> {
    list.iter().map(|n| n.clone()).collect()
}
`,
  };
  const edges = rustCalls(files, "src/config.rs#names", true);
  assert.ok(edges.some((e) => e.startsWith("src/config.rs#") && e.includes("clone")), edges.join(", "));
  assert.deepEqual(edges.filter((e) => e.includes("clone") && !e.endsWith(" inferred")), []);
});

test("a Rust macro call with no path does not link to a macro_rules! in another file's test module", () => {
  // A crate's `matches!` test helper inside `mod tests` is not std's `matches!` elsewhere.
  const files = {
    "src/glob.rs": `pub fn is_glob(c: char) -> bool {
    c == '*'
}

#[cfg(test)]
mod tests {
    macro_rules! matches {
        ($name:ident) => {
            #[test]
            fn $name() {}
        };
    }

    matches!(star);
}
`,
    "src/macros.rs": "macro_rules! log_it {\n    ($e:expr) => {\n        $e\n    };\n}\n",
    "src/lib.rs": `pub fn kind(c: char) -> bool {
    log_it!(c);
    matches!(c, '*' | '?')
}
`,
  };
  const edges = rustCalls(files, "src/lib.rs#kind");
  assert.deepEqual(edges.filter((e) => e.startsWith("src/glob.rs#")), []);
  assert.deepEqual(edges.filter((e) => e.startsWith("src/macros.rs#")), ["src/macros.rs#log_it"], "a top-level macro_rules! in another file still links");
});

test("a Rust macro_rules! in a function does not reach another file", () => {
  const files = {
    "src/glob.rs": "fn helper() {\n    macro_rules! matches {\n        ($n:ident) => {};\n    }\n}\n",
    "src/lib.rs": "pub fn kind(c: char) -> bool {\n    matches!(c, '*')\n}\n",
  };
  assert.deepEqual(rustCalls(files, "src/lib.rs#kind"), []);
});

test("a Rust macro call in the file of a macro_rules! that shadows another does not pick the outer one", () => {
  const files = {
    "src/lib.rs": `macro_rules! m {
    () => { 1 };
}

mod tests {
    macro_rules! m {
        () => { 2 };
    }

    fn t() {
        m!();
    }
}
`,
  };
  assert.deepEqual(rustCalls(files, "src/lib.rs#t", true), []);
});

test("a Rust macro_rules! in an inline module reaches its child module files, #[macro_use] and #[macro_export]", () => {
  const files = {
    // The Rust Reference's textual-scope example: `mod uses_macro;` inside `mod has_macro`.
    "src/lib.rs": `mod has_macro {
    macro_rules! m {
        () => {};
    }

    mod uses_macro;
}

#[macro_use]
mod used {
    macro_rules! u {
        () => {};
    }
}

mod mac {
    #[macro_export]
    macro_rules! x {
        () => {};
    }
}
`,
    "src/has_macro/uses_macro.rs": "pub fn f() {\n    m!();\n}\n",
    "src/other.rs": "pub fn g() {\n    m!();\n    u!();\n    crate::x!();\n}\n",
  };
  assert.deepEqual(rustCalls(files, "src/has_macro/uses_macro.rs#f", true), ["src/lib.rs#m inferred"]);
  assert.deepEqual(rustCalls(files, "src/other.rs#g", true), ["src/lib.rs#u inferred", "src/lib.rs#x inferred"]);
});

test("a Rust macro_rules! in nested inline modules of a non-root file reaches only that module's child files", () => {
  const files = {
    "src/x.rs": "mod a {\n    mod b {\n        macro_rules! m {\n            () => {};\n        }\n\n        mod c;\n    }\n}\n",
    "src/x/a/b/c.rs": "pub fn f() {\n    m!();\n}\n",
    "src/x/a/d.rs": "pub fn g() {\n    m!();\n}\n",
  };
  assert.deepEqual(rustCalls(files, "src/x/a/b/c.rs#f", true), ["src/x.rs#m inferred"]);
  assert.deepEqual(rustCalls(files, "src/x/a/d.rs#g"), []);
});

for (const item of ["const", "static"]) test(`a Rust macro_rules! in a ${item} block does not reach another file`, () => {
  const files = {
    "src/a.rs": `${item} K: u8 = {\n    macro_rules! m {\n        () => { 1 };\n    }\n    m!()\n};\n`,
    "src/b.rs": "fn f() -> u8 {\n    m!()\n}\n",
  };
  assert.deepEqual(rustCalls(files, "src/b.rs#f"), []);
});

test("a Rust macro_rules! re-exported by a use in its module still links from another file as inferred", () => {
  const files = {
    "src/lib.rs": "mod mac {\n    macro_rules! m {\n        () => {};\n    }\n\n    pub(crate) use m;\n}\n",
    "src/other.rs": "pub fn g() {\n    crate::mac::m!();\n}\n",
  };
  assert.deepEqual(rustCalls(files, "src/other.rs#g", true), ["src/lib.rs#m inferred"]);
});

test("a Rust call outside the block of its file's own nested macro_rules! links only as inferred", () => {
  const files = {
    "src/glob.rs": `pub fn is_glob(c: char) -> bool {
    matches!(c, '*' | '?')
}

mod tests {
    macro_rules! matches {
        ($($t:tt)*) => {};
    }

    fn star() {
        matches!(star);
    }
}
`,
  };
  assert.deepEqual(rustCalls(files, "src/glob.rs#is_glob", true), ["src/glob.rs#matches inferred"]);
  assert.deepEqual(rustCalls(files, "src/glob.rs#star", true), ["src/glob.rs#matches extracted"]);
});

test("a Rust method call on a generic receiver links to a method of that name only as inferred", () => {
  const files = {
    "src/config.rs": `pub struct Config;

impl Clone for Config {
    fn clone(&self) -> Config {
        Config
    }
}

pub fn dup<T: Clone>(x: &T) -> T {
    x.clone()
}
`,
  };
  const edges = rustCalls(files, "src/config.rs#dup", true);
  assert.ok(edges.some((e) => e.includes("clone")), edges.join(", "));
  assert.deepEqual(edges.filter((e) => !e.endsWith(" inferred")), []);
});
