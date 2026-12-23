const LANGUAGES = {
  js: "jsx", javascript: "jsx", jsx: "jsx", mjs: "jsx", cjs: "jsx",
  ts: "ts", typescript: "ts", mts: "ts", cts: "ts", tsx: "tsx",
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
        blocks.push({ lang: open.lang, line: open.line, intro: open.intro, code: open.lines.join("\n") });
        open = null;
        lastText = "";
      } else {
        open.lines.push(line);
      }
      return;
    }
    const start = line.match(/^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}|~{3,})\s*\{?\.?([\w+-]*)[^`]*$/);
    if (start) {
      open = { fence: start[1], lang: start[2].toLowerCase(), line: index + 2, intro: lastText, lines: [] };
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
