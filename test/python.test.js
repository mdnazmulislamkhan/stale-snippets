import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startIndex } from "./pypi-index.js";

const CLI = path.join(import.meta.dirname, "../src/cli.js");

const PACKAGES = [
  { name: "globe", version: "1.0.0", files: { "globe/__init__.py": "def spin(): ...\n" } },
  {
    name: "globe", version: "2.0.0",
    files: {
      "globe/__init__.py": [
        "from .core import Globe as Globe, Sphere, load, pick, Marker, Bag, Theme",
        "from typing_extensions import deprecated",
        "from elsewhere import Borrowed",
        '"""spin was removed"""',
        '@deprecated("use Globe")',
        "def old_globe(): ...",
      ].join("\n"),
      "globe/core.py": `
import attrs
from abc import ABC
from pydantic import BaseModel

class Shape(ABC):
    def area(self) -> float: ...

class Sphere(Shape):
    def radius(self) -> float: ...

class Globe:
    def __init__(self, width: int, height: int = 1): ...
    def rotate(self, angle: float) -> "Globe": ...

class Text:
    def upper_text(self) -> str: ...

def load(url: str) -> Globe | Text: ...

def pick() -> Shape: ...

@attrs.define
class Marker:
    label = attrs.field()

class Bag:
    def __init__(self, **values):
        for name, value in values.items():
            setattr(
                self, name, value)

class Theme(BaseModel):
    color: str
`,
      "globe/lazy.py": "def _load():\n    globals()['Atlas'] = 1\n_load()\n",
      "globe/native/__init__.py": "from ._speed import *\n",
      "globe/native/_speed.cpython-313-x86_64-linux-gnu.so": "",
      "globe/moved.py": "raise ImportError('globe.moved is now globe.core')\n",
    },
  },
  { name: "globe", version: "3.0.0", yanked: true, files: { "globe/__init__.py": "" } },
  { name: "globe", version: "3.0.0rc1", files: { "globe/__init__.py": "" } },
  { name: "finished", version: "1.0.0", status: "archived", files: { "finished/__init__.py": "x = 1\n" } },
  { name: "source-only", version: "1.0.0", files: { "source_only/__init__.py": "" } },
  { name: "source-only", version: "2.0.0" },
];

let index;
let root;
let count = 0;
before(async () => {
  index = await startIndex(PACKAGES);
  root = mkdtempSync(path.join(tmpdir(), "stale-snippets-test-"));
});
after(() => {
  index.close();
  rmSync(root, { recursive: true, force: true });
});

function check(files, env = {}) {
  const directory = path.join(root, `docs-${count++}`);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), content);
  }
  return new Promise((resolve, reject) => {
    const options = { env: { ...process.env, PIP_INDEX_URL: index.url, ...env } };
    execFile(process.execPath, [CLI, "--json", "--cache", path.join(root, "store"), directory], options, (error, stdout, stderr) => {
      if (!stdout) return reject(new Error(stderr));
      const result = JSON.parse(stdout);
      return resolve({ ...result, code: error?.code ?? 0, found: result.problems.map(({ line, rule, message }) => `${line} ${rule}: ${message}`) });
    });
  });
}

const document = (code, install = "globe", title = "") => `pip install "${install}"\n\n\`\`\`python${title}\n${code}\n\`\`\`\n`;
const found = async (...args) => (await check({ "a.md": document(...args) })).found;

test("finds names, options, members and modules that the current version no longer has", async () => {
  assert.deepEqual(await found(`from globe import Globe, spin, old_globe
import globe, globe.shapes as shapes
g = Globe(width=1, colour="red")
g.rotate(1).toggle()
globe.stop()
from globe.moved import Globe as Other
old_globe()`), [
    "4 missing-export: 'globe' has no export 'spin' (globe@2.0.0)",
    "5 missing-path: 'globe.shapes' cannot be imported (globe@2.0.0)",
    "6 unknown-option: 'colour' is not a known option of 'Globe' (globe@2.0.0)",
    "7 missing-member: 'toggle' does not exist on 'g.rotate(1)' (globe@2.0.0)",
    "8 missing-export: 'globe' has no export 'stop' (globe@2.0.0)",
    "9 missing-path: 'globe.moved' cannot be imported (globe@2.0.0)",
    "4 deprecated: 'old_globe' is deprecated: use Globe (globe@2.0.0)",
  ].sort((a, b) => parseInt(a) - parseInt(b)));
});

test("says nothing when the files of the package cannot prove a mistake", async () => {
  assert.deepEqual(await found(`from globe import Borrowed, Marker, Bag, Theme, load, pick, __version__
from globe.lazy import Atlas
from globe.native import fast
load("x").rotate(1)
pick().radius()
Marker(label="a")
Bag(a=1).a
Theme(color="red")
"text".missing`), []);
});

test("checks the version that the document installs", async () => {
  assert.deepEqual(await found("from globe import spin", "globe==1.0.0"), []);
  assert.deepEqual(await found("from globe import spin", "globe[all]>=1,<2"), []);
  assert.deepEqual(await found("from globe import Globe", "globe~=1.0"), ["4 missing-export: 'globe' has no export 'Globe' (globe@1.0.0)"]);
  assert.deepEqual(await found("import globe", "globe==9"), ["4 missing-version: 'globe' has no version matching ==9, which this file asks for"]);
});

test("uses the versions of a SKILL.md for the other files of the skill", async () => {
  const { found: problems } = await check({
    "skills/globe/SKILL.md": "uv pip install globe==1.0.0\n",
    "skills/globe/references/api.md": "```py\nfrom globe import spin\n```\n",
    "guide.md": "```py\nfrom globe import spin\n```\n",
  });
  assert.deepEqual(problems, ["2 missing-export: 'globe' has no export 'spin' (globe@2.0.0)"]);
});

test("reports packages that are missing, archived or cannot be read", async () => {
  const { found: problems, unchecked, code } = await check({
    "a.md": "pip install nowhere finished source-only\n\n```python\nimport nowhere, finished\nimport source_only\n```\n",
  });
  assert.deepEqual(problems, [
    "4 missing-package: 'nowhere' is not on PyPI",
    "4 deprecated: the package finished@1.0.0 is deprecated: it is marked as archived on PyPI",
  ]);
  assert.deepEqual(unchecked, [{ name: "source-only", reason: "version 2.0.0 has no wheel" }]);
  assert.equal(code, 1);
});

test("leaves out imports that nobody installs", async () => {
  const { snippets, found: problems } = await check({ "a.md": "```python\nfrom utils import helper\nimport os\n```\n" });
  assert.equal(snippets, 0);
  assert.deepEqual(problems, []);
});

test("skips old code that is shown on purpose", async () => {
  const code = "from globe import spin";
  assert.deepEqual(await found(`${code}  # [!code --]`), []);
  assert.deepEqual(await found(`# Before\n${code}`), []);
  assert.deepEqual(await found(code, "globe", " v1 (old)"), []);
  const prose = "Pass a number to it. A width of zero is allowed, and the globe is never drawn smaller than one pixel.";
  const withIntro = (intro) => ({ "a.md": `pip install globe\n\n${intro}\n\n\`\`\`python\n${code}\n\`\`\`\n` });
  assert.equal((await check(withIntro("Don't do this."))).found.length, 0);
  assert.equal((await check(withIntro(prose))).found.length, 1);
  assert.deepEqual(await found(`try:\n    ${code}\nexcept ImportError:\n    spin = None`), []);
});

test("reads doctest sessions, notebooks and indented blocks", async () => {
  const problem = (line) => [`${line} missing-export: 'globe' has no export 'spin' (globe@2.0.0)`];
  assert.deepEqual(await found(">>> import globe\n>>> globe.spin()\n'done'"), problem(5));
  assert.deepEqual(await found("!pip install globe\n%matplotlib inline\nimport globe\nawait globe.spin()"), problem(7));
  assert.deepEqual((await check({ "a.md": "- pip install globe\n\n  ```python\n  import globe\n  globe.spin()\n  ```\n" })).found, problem(5));
});

test("trusts only the imports of code that does not parse", async () => {
  assert.deepEqual(await found("from globe import Globe, spin\nGlobe(width=1, colour=2)\nresult = <your value>"), [
    "4 missing-export: 'globe' has no export 'spin' (globe@2.0.0)",
  ]);
});

test("does not print the login of a private index", async () => {
  const { unchecked } = await check({ "a.md": document("import other_name", "other-name") }, { PIP_INDEX_URL: index.url.replace("secret", "wrong") });
  assert.match(unchecked[0].reason, /answered 401$/);
  assert.doesNotMatch(unchecked[0].reason, /wrong/);
});
