import assert from "node:assert/strict";
import { test } from "node:test";
import { fencedBlocks, pythonRequirements } from "../src/markdown.js";
import { chooseVersion } from "../src/pypi.js";
import { distributionFor, enclosingCall, expressionBefore, importedModules } from "../src/python.js";

test("chooses the version pip would install", () => {
  const versions = ["1.9", "1.10.0", "2.0.0", "2.1.0rc1", "2.0.0.post1"];
  assert.equal(chooseVersion(versions, "latest"), "2.0.0.post1");
  assert.equal(chooseVersion(versions, "<2"), "1.10.0");
  assert.equal(chooseVersion(versions, "==1.*"), "1.10.0");
  assert.equal(chooseVersion(versions, "~=1.9"), "1.10.0");
  assert.equal(chooseVersion(versions, "==1.9.0"), "1.9");
  assert.equal(chooseVersion(versions, ">=1.0, !=2.0.0, <3"), "1.10.0");
  assert.equal(chooseVersion(versions, "==2.1.0rc1"), "2.1.0rc1");
  assert.equal(chooseVersion(["1.0a1"], "latest"), "1.0a1");
  assert.equal(chooseVersion(versions, "==3"), undefined);
});

test("reads requirements from install commands and lists", () => {
  const read = (markdown) => Object.fromEntries(pythonRequirements(markdown, fencedBlocks(markdown)));
  assert.deepEqual(read("`python -m pip install -U Foo_Bar \"x[extra]>=1, <2\" -r requirements.txt`"),
    { "foo-bar": "latest", x: ">=1, <2", "requirements-txt": "latest" });
  assert.deepEqual(read("uv add a==1.0 && uv run b\npoetry add 'c<3'"), { a: "==1.0", c: "<3" });
  assert.deepEqual(read("pip install a=1 b<c 'd>1 <2' e>=1"), { e: ">=1" });
  assert.deepEqual(read("```text\nd==1.2  # pinned\nnot a requirement\n```\n"), { d: "==1.2" });
});

test("finds the package behind an import", () => {
  assert.equal(distributionFor("google.genai.types", new Set()), "google-genai");
  assert.equal(distributionFor("sklearn.svm", new Set()), "scikit-learn");
  assert.equal(distributionFor("llama_index.llms.openai", new Set(["llama-index-llms-openai"])), "llama-index-llms-openai");
  assert.equal(distributionFor("utils", new Set()), null);
});

test("reads import statements", () => {
  assert.deepEqual(importedModules("import a.b as c, d\nfrom e.f import (\n  g,\n)\nfrom . import h\n"), [
    { module: "a.b", line: 0 }, { module: "d", line: 0 }, { module: "e.f", line: 1 },
  ]);
});

test("finds expressions and calls around a position", () => {
  const before = (code) => expressionBefore(code, code.length);
  assert.equal(before('x = client.chat("a.b)")[0]'), 'client.chat("a.b)")[0]');
  assert.equal(before("f(a, b.c"), "b.c");
  assert.equal(before("x = "), null);
  assert.equal(before("a)"), null);
  assert.equal(enclosingCall("a = make(1, other(2), 'x)', ", 28), "make");
  assert.equal(enclosingCall("a = [1, ", 8), null);
});
