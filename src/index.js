import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { checkSnippets, importedPackages } from "./check.js";
import { codeSnippets, fencedBlocks, pinnedVersions, pythonRequirements } from "./markdown.js";
import { fetchDistribution } from "./pypi.js";
import { checkPython, distributionFor, importedModules, pythonSource } from "./python.js";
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

function readDocument(file) {
  const markdown = readFileSync(file, "utf8");
  const blocks = fencedBlocks(markdown);
  const all = codeSnippets(blocks).map((snippet) => ({ ...snippet, file }));
  return {
    file,
    npmPins: pinnedVersions(markdown, blocks),
    pythonRanges: pythonRequirements(markdown, blocks),
    typescript: all.filter((snippet) => snippet.extension !== "py"),
    python: all.filter((snippet) => snippet.extension === "py"),
  };
}

// The other files of an agent skill are read together with its SKILL.md, so its versions count for them.
function addSkillVersions(documents) {
  const skills = documents.filter(({ file }) => path.basename(file) === "SKILL.md").sort((a, b) => b.file.length - a.file.length);
  for (const document of documents) {
    const skill = skills.find(({ file }) => document.file.startsWith(path.dirname(file) + path.sep));
    if (!skill) continue;
    for (const key of ["npmPins", "pythonRanges"]) {
      const own = [...document[key]].filter(([, range]) => range !== "latest");
      document[key] = new Map([...skill[key], ...own]);
    }
  }
}

const withNpmRequests = ({ typescript, npmPins }) => typescript.map((snippet) => ({
  ...snippet,
  requests: importedPackages(snippet).map((name) => ({ name, range: npmPins.get(name) ?? "latest", fetch: fetchPackage })),
}));

// `installed` has the packages of all documents, because a skill often installs in one file and
// uses the package in another.
const withPythonRequests = ({ python, pythonRanges }, installed) => python.map((snippet) => {
  const source = pythonSource(snippet.code);
  const imports = importedModules(source);
  const requests = imports.flatMap(({ module }) => {
    const name = distributionFor(module, installed);
    return name ? [{ module, name, range: pythonRanges.get(name) ?? "latest", fetch: fetchDistribution }] : [];
  });
  return { ...snippet, source, imports, requests };
});

async function fetchAll(requests, storeDir) {
  const queue = [...requests];
  const fetched = new Map();
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [key, { name, range, fetch }] = next;
      fetched.set(key, await fetch(storeDir, name, range));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_INSTALLS }, worker));
  return fetched;
}

const keyOf = ({ name, range, fetch }) => `${fetch === fetchPackage ? "npm" : "pypi"}:${name}@${range}`;

export async function run(targets, storeDir) {
  const documents = [...new Set(targets.flatMap(markdownFiles))].map(readDocument);
  addSkillVersions(documents);
  const installed = new Set(documents.flatMap(({ pythonRanges }) => [...pythonRanges.keys()]));
  const typescript = documents.flatMap(withNpmRequests).filter((snippet) => snippet.requests.length);
  const python = documents.flatMap((document) => withPythonRequests(document, installed)).filter((snippet) => snippet.requests.length);
  const snippets = [...typescript, ...python];
  const requests = new Map(snippets.flatMap((snippet) => snippet.requests.map((request) => [keyOf(request), request])));
  const fetched = await fetchAll(requests, storeDir);

  const groups = Map.groupBy(typescript, (snippet) => snippet.requests.map(keyOf).sort().join(" "));
  const seen = new Set();
  const found = [...groups.values()].flatMap((group) => {
    const packages = new Map(group[0].requests.map((request) => [request.name, fetched.get(keyOf(request))]));
    return checkSnippets(group, packages);
  });
  found.push(...await checkPython(python.map((snippet) => ({
    ...snippet,
    packages: new Map(snippet.requests.map((request) => [request.module, fetched.get(keyOf(request))])),
  }))));
  const problems = found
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
