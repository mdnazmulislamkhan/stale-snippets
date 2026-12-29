import { normalizeName } from "./pypi.js";

const LANGUAGES = {
  js: "jsx", javascript: "jsx", jsx: "jsx", mjs: "jsx", cjs: "jsx",
  ts: "ts", typescript: "ts", mts: "ts", cts: "ts", tsx: "tsx",
  py: "py", python: "py", python3: "py", pycon: "py", ipython: "py",
};

const IGNORE_COMMENT = /<!--\s*stale-snippets-ignore\s*-->/;

// Every fenced block in the file, with the 1-based line number of its first code line.
export function fencedBlocks(markdown) {
  const blocks = [];
  let open = null;
  let lastText = "";
  markdown.split(/\r?\n/).forEach((line, index) => {
    if (open) {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === open.fence[0] && close[1].length >= open.fence.length) {
        blocks.push({ lang: open.lang, title: open.title, line: open.line, intro: open.intro, code: open.lines.join("\n") });
        open = null;
        lastText = "";
      } else {
        open.lines.push(line);
      }
      return;
    }
    const start = line.match(/^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}|~{3,})\s*\{?\.?([\w+-]*)([^`]*)$/);
    if (start) {
      open = { fence: start[1], lang: start[2].toLowerCase(), title: start[3], line: index + 2, intro: lastText, lines: [] };
    } else if (line.trim()) {
      lastText = line.trim();
    }
  });
  return blocks;
}

export function codeSnippets(blocks) {
  return blocks
    .filter((block) => LANGUAGES[block.lang] && !IGNORE_COMMENT.test(block.intro))
    .map((block) => ({ ...block, extension: LANGUAGES[block.lang] }));
}

const VERSION = String.raw`[\^~]?\d+(?:\.\d+){0,2}(?:-[\w.]+)?`;
const INSTALL = /\b(?:npm\s+(?:i|install|add)|(?:pnpm|yarn|bun)\s+(?:add|install|i))\s+([^\n`&|;]+)/g;
const INSTALL_ARG = new RegExp(String.raw`^((?:@[\w.-]+/)?[\w.-]+)@(${VERSION})$`);
const JSON_ENTRY = new RegExp(String.raw`"((?:@[\w.-]+/)?[\w.-]+)"\s*:\s*"(${VERSION})"`, "g");

// Versions the document itself asks for, in install commands or package.json examples.
export function pinnedVersions(markdown, blocks) {
  const pins = new Map();
  const pin = (name, range) => pins.has(name) || pins.set(name, range);
  for (const [, args] of markdown.matchAll(INSTALL)) {
    for (const arg of args.split(/\s+/)) {
      const match = arg.replace(/^["']|["']$/g, "").match(INSTALL_ARG);
      if (match) pin(match[1], match[2]);
    }
  }
  for (const block of blocks) {
    if (!/^jsonc?$/.test(block.lang) || !/ependencies"/.test(block.code)) continue;
    for (const [, name, range] of block.code.matchAll(JSON_ENTRY)) pin(name, range);
  }
  return pins;
}

const PYTHON_INSTALL = /\b(?:pip3?\s+install|(?:uv|poetry|pdm)\s+add)\s+([^\n`&|;]+)/g;
const CLAUSE = String.raw`(?:===?|~=|!=|<=?|>=?)\s*\d[\w.*+!]*`;
const RANGE = String.raw`${CLAUSE}(?:\s*,\s*${CLAUSE})*`;
const REQUIREMENT = new RegExp(String.raw`^([A-Za-z0-9][\w.-]*)(?:\[[^\]]*\])?\s*(${RANGE})?$`);
const PINNED_LINE = new RegExp(String.raw`^\s*["']?([A-Za-z0-9][\w.-]*(?:\[[^\]]*\])?\s*${RANGE})["']?,?\s*(?:#.*)?$`, "gm");

// Python packages the document installs, with the version range it asks for or "latest".
export function pythonRequirements(markdown, blocks) {
  const listed = blocks.filter((block) => /^(?:|txt|text|toml|requirements)$/.test(block.lang))
    .flatMap((block) => [...block.code.matchAll(PINNED_LINE)].map(([, requirement]) => requirement));
  const installed = [...markdown.matchAll(PYTHON_INSTALL)]
    .flatMap(([, args]) => args.match(/"[^"]*"|'[^']*'|\S+/g) ?? []);
  const ranges = new Map();
  for (const text of [...installed, ...listed]) {
    const match = text.trim().replace(/^["']|["']$/g, "").match(REQUIREMENT);
    if (!match) continue;
    const name = normalizeName(match[1]);
    if (!ranges.has(name) || ranges.get(name) === "latest") ranges.set(name, match[2] ?? "latest");
  }
  return ranges;
}
