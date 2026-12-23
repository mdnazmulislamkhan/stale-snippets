import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { checkSnippets, importedPackages } from "./check.js";
import { codeSnippets, fencedBlocks, pinnedVersions } from "./markdown.js";
import { fetchPackage } from "./store.js";

const CONCURRENT_INSTALLS = 6;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
const WARNINGS = new Set(["deprecated", "not-on-npm"]);

export function markdownFiles(target) {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const child = path.join(target, entry.name);
      if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : markdownFiles(child);
      // A changelog describes old versions on purpose.
      return entry.isFile() && /\.mdx?$/i.test(entry.name) && !/^changelog/i.test(entry.name) ? [child] : [];
    });
}

function readSnippets(file) {
  const markdown = readFileSync(file, "utf8");
  const blocks = fencedBlocks(markdown);
  const pins = pinnedVersions(markdown, blocks);
  return codeSnippets(blocks)
    .map((snippet) => ({
      ...snippet,
      file,
      requests: importedPackages(snippet).map((name) => ({ name, range: pins.get(name) ?? "latest" })),
    }))
    .filter((snippet) => snippet.requests.length);
}

async function fetchAll(requests, storeDir) {
  const queue = [...requests];
  const fetched = new Map();
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [key, { name, range }] = next;
      fetched.set(key, await fetchPackage(storeDir, name, range));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_INSTALLS }, worker));
  return fetched;
}

const keyOf = ({ name, range }) => `${name}@${range}`;

export async function run(targets, storeDir) {
  const snippets = [...new Set(targets.flatMap(markdownFiles))].flatMap(readSnippets);
  const requests = new Map(snippets.flatMap((snippet) => snippet.requests.map((request) => [keyOf(request), request])));
  const fetched = await fetchAll(requests, storeDir);

  const groups = Map.groupBy(snippets, (snippet) => snippet.requests.map(keyOf).sort().join(" "));
  const seen = new Set();
  const problems = [...groups.values()]
    .flatMap((group) => {
      const packages = new Map(group[0].requests.map((request) => [request.name, fetched.get(keyOf(request))]));
      return checkSnippets(group, packages);
    })
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .filter(({ file, rule, message }) => {
      const key = `${file}\0${rule}\0${message}`;
      return !seen.has(key) && seen.add(key);
    })
    .map((problem) => ({ ...problem, severity: WARNINGS.has(problem.rule) ? "warning" : "error" }));

  return {
    snippets: snippets.length,
    packages: requests.size,
    problems,
    unchecked: [...fetched.values()].filter((pkg) => pkg.status === "failed").map(({ name, reason }) => ({ name, reason })),
  };
}
