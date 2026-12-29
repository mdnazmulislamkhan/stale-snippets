import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeName } from "./pypi.js";
import { isCounterexample, shorten } from "./text.js";
import { allowsAccessors, canHaveMember, definitions, findModule, isDynamic, isMissing, isSelfContained, mentions } from "./wheel.js";

const PYRIGHT = createRequire(import.meta.url).resolve("pyright/index.js");

// Pyright gets slow when one run has to keep too many packages in memory.
const GROUPS_PER_RUN = 12;
const PARALLEL_RUNS = 2;

const SETTINGS = {
  typeCheckingMode: "off",
  pythonVersion: "3.13",
  reportAttributeAccessIssue: "error",
  reportCallIssue: "error",
  reportDeprecated: "warning",
};

// An import name says nothing certain about the PyPI name, and names such as `utils` and `app`
// belong to somebody on PyPI. So a package is only checked when the documents install it, or when
// it is one of these.
const SAME_NAME = new Set(`
  accelerate aiohttp altair anthropic boto3 botocore catboost celery chromadb click cohere crewai crewai_tools
  dask datasets diffusers django dspy duckdb evaluate fastapi fastmcp flask flax gensim gradio groq httpx
  huggingface_hub instructor jax keras langchain langchain_anthropic langchain_community langchain_core
  langchain_google_genai langchain_openai langchain_text_splitters langgraph langsmith lightgbm litellm llama_index
  matplotlib mcp mistralai mlflow networkx nltk numpy ollama onnxruntime openai optax optuna ortools pandas peft
  plotly polars pyarrow pydantic pydantic_ai pydantic_settings pymongo pytest qdrant_client ragas redis requests rich
  safetensors scipy scrapy seaborn selenium sentence_transformers shap smolagents spacy sqlalchemy sqlmodel starlette
  statsmodels streamlit sympy tenacity tiktoken tokenizers torch torchaudio torchvision transformers trl typer
  vllm wandb xarray xgboost zarr
`.trim().split(/\s+/));

const OTHER_NAME = new Map(Object.entries({
  "agents": "openai-agents", "bs4": "beautifulsoup4", "cv2": "opencv-python", "docx": "python-docx", "dotenv": "python-dotenv",
  "faiss": "faiss-cpu", "fitz": "pymupdf", "google.adk": "google-adk", "google.genai": "google-genai",
  "google.generativeai": "google-generativeai", "jwt": "pyjwt", "llama_index.core": "llama-index-core",
  "pptx": "python-pptx", "skimage": "scikit-image", "sklearn": "scikit-learn", "umap": "umap-learn", "yaml": "pyyaml",
}));

// Doctest prompts and notebook commands are not Python. Every line keeps its number.
export function pythonSource(code) {
  const lines = code.split("\n");
  const isSession = lines.some((line) => /^\s*>>> /.test(line));
  const source = lines.map((line) => {
    if (!isSession) return line.replace(/^(\s*)([%!])/, "$1pass  # $2");
    return /^\s*(?:>>>|\.\.\.)(?: |$)/.test(line) ? line.replace(/^\s*(?:>>>|\.\.\.) ?/, "") : "";
  });
  const indents = source.filter((line) => line.trim()).map((line) => line.match(/^\s*/)[0].length);
  const indent = Math.min(...indents);
  return source.map((line) => line.slice(indent)).join("\n");
}

const IMPORT = /^[ \t]*(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import\b|import[ \t]+([^\n#;]+))/gm;

export function importedModules(source) {
  return [...source.matchAll(IMPORT)].flatMap((match) => {
    const line = source.slice(0, match.index).split("\n").length - 1;
    const modules = match[1] ? [match[1]] : match[2].split(",").map((part) => part.trim().split(/\s+/)[0]);
    return modules.filter((module) => /^[A-Za-z_][\w.]*$/.test(module)).map((module) => ({ module, line }));
  });
}

export function distributionFor(module, installed) {
  const parts = module.split(".");
  const prefixes = parts.map((_, i) => parts.slice(0, parts.length - i).join("."));
  const named = prefixes.find((prefix) => installed.has(normalizeName(prefix)));
  if (named) return normalizeName(named);
  const known = prefixes.find((prefix) => OTHER_NAME.has(prefix));
  if (known) return OTHER_NAME.get(known);
  return SAME_NAME.has(parts[0]) ? normalizeName(parts[0]) : null;
}

// Walks back from `end` over strings and closed brackets, until `stops` accepts a character.
function scanBack(source, end, stops) {
  let depth = 0;
  for (let at = end; at > 0; at--) {
    const char = source[at - 1];
    if (char === '"' || char === "'") {
      at = source.lastIndexOf(char, at - 2) + 1;
      if (at < 1) return null;
    } else if (")]}".includes(char)) {
      depth++;
    } else if (depth > 0) {
      if ("([{".includes(char)) depth--;
    } else if (stops(char)) {
      return at;
    }
  }
  return depth === 0 ? 0 : null;
}

// The expression that ends right before `end`, such as `client.chat("a.b")`.
export function expressionBefore(source, end) {
  const start = scanBack(source, end, (char) => !/[\w.]/.test(char));
  return start === null || !/^[\w"'([{]/.test(source.slice(start, end)) ? null : source.slice(start, end);
}

// Name of the function whose arguments `at` is in.
export function enclosingCall(source, at) {
  const open = scanBack(source, at, (char) => "([{".includes(char));
  return open === null ? null : source.slice(0, open).match(/(\w+)\s*\($/)?.[1] ?? null;
}

function offsetOf(source, { line, character }) {
  const lines = source.split("\n");
  return lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0) + character;
}

async function pyright(directory, include, environments) {
  writeFileSync(path.join(directory, "pyrightconfig.json"), JSON.stringify({ ...SETTINGS, include: [include], executionEnvironments: environments }));
  // Without a PATH it finds no Python, so packages installed on this computer cannot change the result.
  const env = { HOME: directory, USERPROFILE: directory, PATH: "", SystemRoot: process.env.SystemRoot };
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, [PYRIGHT, "-p", directory, "--outputjson"], { env, cwd: directory, maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) =>
      (stdout.includes("{") ? resolve(stdout) : reject(new Error(`pyright failed: ${stderr.trim() || error.message}`))));
  });
  const { generalDiagnostics } = JSON.parse(output.slice(output.indexOf("{")));
  return Map.groupBy(generalDiagnostics, (diagnostic) => path.basename(diagnostic.file));
}

const labelOf = (pkg) => `${pkg.name}@${pkg.version}`;

const HANDLES_OLD_VERSIONS = /^\s*except\b.*\b(?:ImportError|ModuleNotFoundError|AttributeError)\b/m;

function importProblems({ imports, packages }) {
  return imports.flatMap(({ module, line }) => {
    const pkg = packages.get(module);
    if (pkg?.status === "missing") return [{ line, rule: "missing-package", message: `'${pkg.name}' is not on PyPI` }];
    if (pkg?.status === "missing-version") {
      return [{ line, rule: "missing-version", message: `'${pkg.name}' has no version matching ${pkg.range}, which this file asks for` }];
    }
    if (pkg?.status !== "ok") return [];
    const problems = [];
    if (pkg.deprecated) problems.push({ line, rule: "deprecated", message: `the package ${labelOf(pkg)} is deprecated: ${pkg.deprecated}` });
    if (isMissing(pkg.root, module)) problems.push({ line, rule: "missing-path", message: `'${module}' cannot be imported (${labelOf(pkg)})` });
    return problems;
  });
}

function missingName(name, module, pkg) {
  if (pkg?.status !== "ok" || /^__\w+__$/.test(name) || isDynamic(pkg.root, module)) return null;
  if (isMissing(pkg.root, module) || findModule(pkg.root, `${module}.${name}`) || mentions(pkg.root, module, name)) return null;
  return { rule: "missing-export", message: `'${module}' has no export '${name}' (${labelOf(pkg)})` };
}

function describe(diagnostic, { source, packages }) {
  const { message, rule, range } = diagnostic;
  const start = offsetOf(source, range.start);
  const name = source.slice(start, offsetOf(source, range.end));
  // The packages a class or function can come from.
  const ownersOf = (name, kinds = ["class", "def"]) => {
    if (new RegExp(String.raw`\b(?:class|def)\s+${name}\b`).test(source)) return [];
    return [...new Set(packages.values())].filter((pkg) =>
      pkg.status === "ok" && definitions(pkg.root).get(name)?.some(({ kind }) => kinds.includes(kind)));
  };
  const labels = (owners) => owners.map(labelOf).join(" or ");

  if (rule === "reportAttributeAccessIssue") {
    if (message.endsWith("is unknown import symbol")) {
      const module = [...source.slice(0, start).matchAll(/\bfrom[ \t]+([\w.]+)[ \t]+import\b/g)].at(-1)?.[1];
      return module ? missingName(name, module, packages.get(module)) : null;
    }
    const module = message.match(/is not a known attribute of module "([\w.]+)"/)?.[1];
    if (module) return missingName(name, module, packages.get(module));
    const type = message.match(/^Cannot access attribute "\w+" for class "(?:type\[)?(\w+)/)?.[1];
    const owners = type ? ownersOf(type, ["class"]) : [];
    const isAccessor = source.startsWith(".", start + name.length);
    if (!owners.length || owners.some(({ root }) => canHaveMember(root, type, name) || (isAccessor && allowsAccessors(root)))) return null;
    const end = source.lastIndexOf(".", start);
    const target = expressionBefore(source, end);
    if (!target) return null;
    return {
      rule: "missing-member",
      message: `'${name}' does not exist on '${shorten(target)}' (${labels(owners)})`,
      target: { from: end - target.length, to: end },
    };
  }

  if (rule === "reportCallIssue" && message.startsWith("No parameter named")) {
    const callee = enclosingCall(source, start);
    const owners = callee ? ownersOf(callee) : [];
    if (!owners.length || !owners.every(({ root }) => isSelfContained(root, callee))) return null;
    return { rule: "unknown-option", message: `'${name}' is not a known option of '${callee}' (${labels(owners)})` };
  }

  if (rule === "reportDeprecated") {
    const [, symbol, type] = message.match(/"(\w+)"(?: in class "(\w+)")?/) ?? [];
    const owners = symbol ? ownersOf(type ?? symbol) : [];
    const advice = message.split("\n").slice(1).join(" ").trim();
    return owners.length ? { rule: "deprecated", message: `'${symbol}' is deprecated${advice ? `: ${shorten(advice)}` : ""} (${labels(owners)})` } : null;
  }
  return null;
}

// One value can have several types, and then pyright complains about each one that lacks the
// attribute, even when another one has it. This asks for the whole type of every target.
async function findUnions(directory, environments, files) {
  const candidates = files.flatMap((file) => file.problems.filter((problem) => problem.target).map((problem) => ({ file, problem })));
  if (!candidates.length) return new Set();
  candidates.forEach(({ file: { source, folder }, problem: { target } }, index) => {
    const probe = `${source.slice(0, target.from)}reveal_type(${source.slice(target.from, target.to)})${source.slice(target.to)}`;
    writeFileSync(path.join(directory, folder, `probe${index}.py`), probe);
  });
  const diagnostics = await pyright(directory, "**/probe*.py", environments);
  return new Set(candidates.filter((_, index) => {
    const type = diagnostics.get(`probe${index}.py`)?.find(({ message }) => message.startsWith("Type of "))?.message;
    return !type || type.includes(" | ");
  }).map(({ problem }) => problem));
}

// A top-level `await` is a syntax error too, but notebooks and many documents use it.
const isSyntaxError = ({ rule, severity, message }) =>
  !rule && severity === "error" && !/^"(?:await|yield|return)"|^Use of "async"/.test(message);

function problemsIn(file, diagnostics) {
  if (HANDLES_OLD_VERSIONS.test(file.source)) return [];
  const broken = diagnostics.some(isSyntaxError);
  const described = diagnostics.flatMap((diagnostic) => {
    const problem = describe(diagnostic, file);
    // In code that does not parse, only the import lines can be trusted.
    return problem && (!broken || problem.rule === "missing-export") ? [{ line: diagnostic.range.start.line, ...problem }] : [];
  });
  return [...importProblems(file), ...described];
}

async function checkBatch(groups) {
  const directory = mkdtempSync(path.join(tmpdir(), "stale-snippets-"));
  try {
    const files = groups.flatMap(({ snippets }, group) => snippets.map((snippet, index) => {
      const file = { ...snippet, folder: `group${group}`, name: `snippet${group}_${index}.py` };
      mkdirSync(path.join(directory, file.folder), { recursive: true });
      writeFileSync(path.join(directory, file.folder, file.name), file.source);
      return file;
    }));
    const roots = new Set(groups.flatMap((group) => group.roots));
    const environments = [
      ...groups.map((group, index) => ({ root: `group${index}`, extraPaths: group.roots })),
      // Files of a package have to find each other too.
      ...[...roots].map((root) => ({ root })),
    ];
    const diagnostics = await pyright(directory, "**/snippet*.py", environments);
    for (const file of files) file.problems = problemsIn(file, diagnostics.get(file.name) ?? []);
    const unions = await findUnions(directory, environments, files);
    return files.flatMap((file) => file.problems
      .filter((problem) => !unions.has(problem) && !isCounterexample(file, problem.line))
      .map(({ line, rule, message }) => ({ file: file.file, line: file.line + line, rule, message })));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// `snippets` have `packages`, a map from module name to a downloaded package.
export async function checkPython(snippets) {
  const rootsOf = ({ packages }) => [...new Set([...packages.values()].flatMap((pkg) => pkg.root ?? []))].sort();
  const groups = [...Map.groupBy(snippets, (snippet) => rootsOf(snippet).join("\n")).values()]
    .map((group) => ({ snippets: group, roots: rootsOf(group[0]) }))
    .sort((a, b) => a.roots.join().localeCompare(b.roots.join()));
  const problems = [];
  const worker = async () => {
    while (groups.length) problems.push(...await checkBatch(groups.splice(0, GROUPS_PER_RUN)));
  };
  await Promise.all(Array.from({ length: PARALLEL_RUNS }, worker));
  return problems;
}
