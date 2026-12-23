import assert from "node:assert/strict";
import { test } from "node:test";
import { codeSnippets, fencedBlocks, pinnedVersions } from "../src/markdown.js";

const pins = (markdown) => Object.fromEntries(pinnedVersions(markdown, fencedBlocks(markdown)));

test("finds fenced blocks with their first code line", () => {
  const markdown = "text\n\n```js title=\"a.js\"\none\ntwo\n```\n\n- item\n  ~~~ts\n  three\n  ~~~\n";
  assert.deepEqual(fencedBlocks(markdown).map(({ lang, line, code }) => ({ lang, line, code })), [
    { lang: "js", line: 4, code: "one\ntwo" },
    { lang: "ts", line: 10, code: "  three" },
  ]);
});

test("does not end a long fence at a shorter one", () => {
  const [block, ...rest] = fencedBlocks("````md\n```js\ncode\n```\n````\n");
  assert.equal(block.code, "```js\ncode\n```");
  assert.equal(rest.length, 0);
});

test("handles Windows line endings and an unclosed fence", () => {
  assert.equal(fencedBlocks("```js\r\none\r\n```\r\n")[0].code, "one");
  assert.deepEqual(fencedBlocks("```js\none"), []);
});

test("keeps only JavaScript and TypeScript", () => {
  const blocks = fencedBlocks("```tsx\na\n```\n```python\nb\n```\n```\nc\n```\n```MJS\nd\n```\n");
  assert.deepEqual(codeSnippets(blocks).map(({ extension }) => extension), ["tsx", "jsx"]);
});

test("reads versions from install commands and package.json examples", () => {
  assert.deepEqual(pins("`npm install -D zod@3 @scope/a@^1.2.0 plain`\n\n`pnpm add \"b@~2.1\"`"), { zod: "3", "@scope/a": "^1.2.0", b: "~2.1" });
  assert.deepEqual(pins('```json\n{ "devDependencies": { "c": "^4.0.0", "d": "workspace:*" } }\n```\n'), { c: "^4.0.0" });
  assert.deepEqual(pins("npm i x@latest y@<version>"), {});
});
