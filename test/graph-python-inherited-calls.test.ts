/**
 * A Python method call on the instance that reaches a method an ancestor class defines: the
 * base may be written as a generic subscript (`Field[str]`), and the instance may be named
 * otherwise than `self`, since a method's first parameter binds it whatever its name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildGraph } from "../src/graph/build.js";
import { readGraph, wiringPath } from "../src/graph/write.js";

const FIELDS = `import typing

T = typing.TypeVar("T")


class Field(typing.Generic[T]):
    def make_error(self, key):
        return key


class String(Field[str]):
    def _deserialize(self, value):
        raise self.make_error("invalid")


class Child(String):
    def check(self):
        return self.make_error("child")


class Strict(Field[str]):
    def make_error(self, key):
        return key.upper()

    def _deserialize(self, value):
        raise self.make_error("invalid")


class Unrelated:
    def make_error(self, key):
        return key


class Loose(typing.Mapping[str, int]):
    def _deserialize(self, value):
        raise self.make_error("invalid")
`;

const LOGGER = `class Logger:
    def _log(self, level, message):
        return level, message

    def info(__self, message, *args):
        __self._log("INFO", message)

    def debug(__self, message: str = "", *args):
        __self._log("DEBUG", message)

    def ready(*args):
        args._log("READY", "")

    def bare():
        return None

    @staticmethod
    def static(__self):
        __self._log("STATIC", "")

    @property
    def level(__self):
        return __self._log("LEVEL", "")

    def nested(__self):
        def inner(message):
            __self._log("INNER", message)

        def shadowed(__self):
            __self._log("SHADOWED", "")

        return inner, shadowed


def helper(__self):
    __self._log("HELPER", "")
`;

test("a call on the instance reaches the method a generic base or a renamed first parameter gives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-py-inherited-"));
  try {
    writeFileSync(join(dir, "fields.py"), FIELDS);
    writeFileSync(join(dir, "logger.py"), LOGGER);
    await buildGraph(dir);
    const graph = readGraph(wiringPath(join(dir, "graft")))!;
    const callers = (target: string) =>
      graph.edges
        .filter((e) => e.relation === "calls" && e.target === target)
        .map((e) => `${e.source} ${e.confidence}`)
        .sort();

    // A generic base is the class it subscripts; a subclass's own override wins, and an
    // unrelated class's namesake or a base outside the repository gives nothing.
    assert.deepEqual(callers("fields.py#Field.make_error"), ["fields.py#Child.check extracted", "fields.py#String._deserialize extracted"]);
    assert.deepEqual(callers("fields.py#Strict.make_error"), ["fields.py#Strict._deserialize extracted"]);
    assert.deepEqual(callers("fields.py#Unrelated.make_error"), []);
    // A method's first parameter is the instance whatever its name, and a nested function sees it
    // unless a parameter of its own hides it; a staticmethod's, a splat and a plain function's are not.
    assert.deepEqual(callers("logger.py#Logger._log"), [
      "logger.py#Logger.debug extracted",
      "logger.py#Logger.info extracted",
      "logger.py#Logger.level extracted",
      "logger.py#Logger.nested.inner extracted",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
