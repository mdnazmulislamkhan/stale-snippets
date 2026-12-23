import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { startRegistry } from "./registry.js";

const CLI = path.join(import.meta.dirname, "../src/cli.js");

const globe = (version, types) => ({ name: "globe", version, types: "index.d.ts", files: { "index.js": "", "index.d.ts": types } });

const PACKAGES = [
  globe("1.0.0", `
    export interface Globe { toggle(): void }
    export default function createGlobe(canvas: HTMLCanvasElement, options: { width: number; onRender?: () => void }): Globe;
    export function spin(): void;`),
  globe("2.0.0", `
    export interface Globe { destroy(): void }
    export class Shape { id: string }
    export class Ball extends Shape { radius: number }
    export interface Request extends Empty { url: string }
    interface Empty {}
    export default function createGlobe(canvas: HTMLCanvasElement, options: { width: number }): Globe;
    export function rotate(): void;
    export function onPick(handler: (shape: Shape, request: Request) => void): void;
    export function load(): Promise<{ items: string[] }>;
    export function open(url: string): void;
    export function open(options: { url: string }): void;
    declare function useNew(): void;
    export {
      useNew,
      /** @deprecated use \`useNew\` instead */
      useNew as useOld,
    };`),
  { name: "untyped", version: "1.0.0", main: "index.js", files: { "index.js": "", "lib/tool.js": "", "style.css": "" } },
  { name: "@types/untyped", version: "1.0.0", types: "index.d.ts", files: { "index.d.ts": "export function known(): void;" } },
  { name: "abandoned", version: "1.0.0", deprecated: "use globe", files: { "index.js": "" } },
  { name: "broken", version: "1.0.0", dependencies: { "not-published": "^1.0.0" }, files: { "index.js": "" } },
  {
    name: "@vendor/exported", version: "1.0.0",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" }, "./themes/*.css": "./themes/*.css" },
    files: { "index.js": "", "index.d.ts": "export const value: number;", "inner.js": "", "themes/dark.css": "" },
  },
];

let registry;
let count = 0;
before(async () => { registry = await startRegistry(PACKAGES); });
after(() => registry.close());

function cli(...args) {
  const env = {
    ...process.env,
    npm_config_registry: registry.url,
    npm_config_cache: path.join(registry.root, "npm-cache"),
    npm_config_fetch_retries: "0",
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, "--cache", path.join(registry.root, "store"), ...args], { env }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}

function write(files) {
  const directory = path.join(registry.root, `docs-${count++}`);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), content);
  }
  return directory;
}

const fence = (code, lang = "js") => `\`\`\`${lang}\n${code}\n\`\`\`\n`;

async function problemsIn(markdown) {
  const { stdout } = await cli("--json", write({ "a.md": markdown }));
  return JSON.parse(stdout).problems.map(({ line, rule, message }) => `${line} ${rule}: ${message}`);
}

test("finds names, members and options that the current version no longer has", async () => {
  const code = `import createGlobe, { spin } from "globe";
const globe = createGlobe(document.getElementById("map"), { width: 1, onRender() {} });
globe.toggle();`;
  assert.deepEqual(await problemsIn(fence(code)), [
    "2 missing-export: 'globe' has no export 'spin' (globe@2.0.0)",
    "3 unknown-option: 'onRender' is not a known option (globe@2.0.0)",
    "4 missing-member: 'toggle' does not exist on 'globe' (globe@2.0.0)",
  ]);
});

test("checks against the version the document installs", async () => {
  const code = fence('import { spin } from "globe";');
  assert.deepEqual(await problemsIn(`\`npm install globe@1\`\n\n${code}`), []);
  assert.deepEqual(await problemsIn(`${fence('{ "dependencies": { "globe": "^1.0.0" } }', "json")}${code}`), []);
  assert.deepEqual(await problemsIn(`Run \`npm i globe@9\`:\n\n${code}`), [
    "4 missing-version: 'globe' has no version matching 9, which this file asks for",
  ]);
});

test("reports deprecated exports with the advice of the package", async () => {
  assert.deepEqual(await problemsIn(fence('import { useOld } from "globe";\nuseOld();')), [
    "2 deprecated: 'useOld' is deprecated: use `useNew` instead (globe@2.0.0)",
  ]);
});

test("reports packages and paths that do not exist", async () => {
  const code = `import a from "not-published";
import b from "@vendor/private";
import c from "globe/extra";
import d from "abandoned";
import e from "@vendor/exported/inner";`;
  assert.deepEqual(await problemsIn(fence(code)), [
    "2 missing-package: 'not-published' is not on npm",
    "3 not-on-npm: '@vendor/private' is not on npm",
    "4 missing-path: 'globe/extra' cannot be imported (globe@2.0.0)",
    "5 deprecated: the package abandoned@1.0.0 is deprecated: use globe",
    "6 missing-path: '@vendor/exported/inner' cannot be imported (@vendor/exported@1.0.0)",
  ]);
});

test("uses @types packages and accepts files that have no types", async () => {
  const code = `import { known, forgotten } from "untyped";
import tool from "untyped/lib/tool";
import "untyped/style.css";
import "@vendor/exported/themes/dark.css";`;
  assert.deepEqual(await problemsIn(fence(code)), [
    "2 missing-export: 'untyped' has no export 'forgotten' (untyped@1.0.0)",
  ]);
});

test("reads require calls", async () => {
  assert.deepEqual(await problemsIn(fence('const globe = require("globe");\nglobe.spin();')), [
    "3 missing-member: 'spin' does not exist on 'globe' (globe@2.0.0)",
  ]);
});

test("stays quiet where a missing name proves nothing", async () => {
  const code = `import { load, onPick, open } from "globe";
import local from "./local";
import alias from "@/components/button";
import own from "my-package";
import shared from "@my-org/shared";
onPick((shape, request) => {
  shape.radius;
  request.user;
});
open({ url: "x" });
const result = await load();
const items = result.items || result.body.items;
undeclared.anything();`;
  assert.deepEqual(await problemsIn(fence(code, "ts")), []);
});

test("skips examples that show old code on purpose", async () => {
  const code = fence('import { spin } from "globe";');
  assert.deepEqual(await problemsIn(`**Before (v1):**\n\n${code}`), []);
  assert.deepEqual(await problemsIn(`<!-- stale-snippets-ignore -->\n${code}`), []);
  assert.deepEqual(await problemsIn(fence('// ❌ gone in v2\nimport { spin } from "globe";\n// ✅\nimport { missing } from "globe";')), [
    "5 missing-export: 'globe' has no export 'missing' (globe@2.0.0)",
  ]);
});

test("checks only the imports of a snippet that does not parse", async () => {
  const code = 'import createGlobe, { spin } from "globe";\ncreateGlobe(canvas, { ... }).toggle(';
  assert.deepEqual(await problemsIn(fence(code)), ["2 missing-export: 'globe' has no export 'spin' (globe@2.0.0)"]);
});

test("keeps snippets of different files apart", async () => {
  const directory = write({
    "one.md": fence('import { rotate } from "globe";'),
    "two.md": fence('import { value } from "@vendor/exported";'),
    "three.md": fence('import { spin } from "globe";\nimport { value } from "@vendor/exported";'),
    "CHANGELOG.md": fence('import { spin } from "globe";'),
    "node_modules/x/README.md": fence('import { spin } from "globe";'),
  });
  const { stdout, code } = await cli(directory);
  assert.equal(code, 1);
  assert.equal(stdout, `${path.join(directory, "three.md")}
  2  error  'globe' has no export 'spin' (globe@2.0.0)  missing-export

3 snippets, 2 packages: 1 errors, 0 warnings
`);
});

test("installs a version once when two ranges resolve to it", async () => {
  const directory = write({
    "a.md": `npm i globe@1\n${fence('import { spin } from "globe";')}`,
    "b.md": `npm i globe@1.0.0\n${fence('import { spin } from "globe";')}`,
  });
  const { code, stderr } = await cli("--cache", path.join(registry.root, "fresh-store"), directory);
  assert.equal(stderr, "");
  assert.equal(code, 0);
});

test("sets the exit code", async () => {
  const warning = write({ "a.md": fence('import { useOld } from "globe";') });
  assert.equal((await cli(warning)).code, 0);
  assert.equal((await cli("--strict", warning)).code, 1);

  const uninstallable = await cli(write({ "a.md": fence('import "broken";') }));
  assert.equal(uninstallable.code, 2);
  assert.match(uninstallable.stderr, /could not check broken: npm error/);

  assert.equal((await cli()).code, 2);
  assert.equal((await cli("--nope")).code, 2);
  assert.match((await cli("missing.md")).stderr, /^stale-snippets: ENOENT/);
});
