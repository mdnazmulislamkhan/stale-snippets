// What can be read from the Python files of an unpacked wheel, without running them.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const texts = new Map();

const withoutComments = (code) => code.replace(/"""[^]*?"""|'''[^]*?'''|#.*/g, "");

function read(file) {
  if (!texts.has(file)) texts.set(file, readFileSync(file, "utf8"));
  return texts.get(file);
}

// Where a module lives in an unpacked wheel. `init` is null for a namespace package.
export function findModule(root, module) {
  const base = path.join(root, ...module.split("."));
  const folder = path.dirname(base);
  const file = [`${base}.pyi`, `${base}.py`].find(existsSync);
  if (existsSync(base)) {
    return { init: [path.join(base, "__init__.pyi"), path.join(base, "__init__.py")].find(existsSync) ?? file ?? null };
  }
  if (file) return { init: file };
  const name = `${path.basename(base)}.`;
  const compiled = existsSync(folder) && readdirSync(folder).some((entry) => entry.startsWith(name) && /\.(?:so|pyd)$/.test(entry));
  return compiled ? { init: null } : null;
}

// Modules that fill in their names while they run. What is missing in their text proves nothing.
export function isDynamic(root, module, visited = new Set()) {
  if (visited.has(module)) return false;
  visited.add(module);
  const init = findModule(root, module)?.init;
  if (!init) return true;
  const text = withoutComments(read(init));
  if (/\b(?:globals|vars|locals)\(\)(?:\[|\.update|\.setdefault)|\bsys\.modules\b|\b__getattr__\b|\b__path__\b|\bsetattr\(\s*(?:sys|\w*mod)|\bfind_current_module\(/.test(text)) return true;
  const inPackage = /__init__\.pyi?$/.test(init) ? module.split(".") : module.split(".").slice(0, -1);
  return [...text.matchAll(/^\s*from\s+(\.*)([\w.]*)\s+import\s+\*/gm)].some(([, dots, name]) => {
    const base = dots ? inPackage.slice(0, inPackage.length - dots.length + 1) : [];
    return isDynamic(root, [...base, ...(name ? [name] : [])].join("."), visited);
  });
}

export function isMissing(root, module) {
  const parts = module.split(".");
  const found = findModule(root, module);
  // Some packages keep a file at the old place that does nothing but raise an ImportError.
  if (found?.init) return /^raise\b/m.test(withoutComments(read(found.init)));
  if (found || parts.length < 2) return false;
  const parent = parts.slice(0, -1).join(".");
  return findModule(root, parent) ? !isDynamic(root, parent) : isMissing(root, parent);
}

// Names that a package takes from another package cannot be followed, because only its own files are here.
export function mentions(root, module, name) {
  return new RegExp(String.raw`\b${name}\b`).test(withoutComments(read(findModule(root, module).init)));
}

// Type stubs are left out. For compiled code they are often written by hand and incomplete, so what
// they lack proves nothing.
function sourceFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

const DEFINITION = /^[ \t]*(?:async[ \t]+)?(class|def)[ \t]+(\w+)[ \t]*(.*)/;
const HARMLESS_DECORATOR = /^@(?:\w+\.)*(?:abstractmethod|classmethod|dataclass|deprecated|final|override|overload|property|runtime_checkable|staticmethod|total_ordering)\b/;

const indentOf = (line) => line.match(/^\s*/)[0].length;

// Decorators can change what a function or class accepts, and pyright ignores the ones it cannot read.
function hasUnknownDecorator(lines, at) {
  const indent = indentOf(lines[at]);
  for (let above = at - 1; above >= 0 && lines[above].trim(); above--) {
    if (indentOf(lines[above]) !== indent || lines[above].trim() === ")") continue;
    if (!lines[above].trimStart().startsWith("@")) return false;
    if (!HARMLESS_DECORATOR.test(lines[above].trimStart())) return true;
  }
  return false;
}

// Names of the base classes in `(Base, module.Other[T], metaclass=Meta):`, or null when the header
// goes on in the next line.
function basesIn(header) {
  if (header.startsWith(":")) return [];
  const list = header.match(/^\(([^()]*)\)\s*:/)?.[1].replace(/\[.*?\](?!\s*\])/g, "");
  return list?.split(",").map((base) => base.trim()).filter((base) => base && !base.includes("=")).map((base) => base.split(".").at(-1)) ?? null;
}

function definitionsOf(file) {
  const lines = read(file).split("\n");
  return lines.flatMap((line, at) => {
    const match = line.match(DEFINITION);
    if (!match) return [];
    const [, kind, name, header] = match;
    return [{ name, kind, lines, at, bases: kind === "class" ? basesIn(header) : [], decorated: hasUnknownDecorator(lines, at) }];
  });
}

const indexes = new Map();

// All classes and functions of a wheel, by name.
export function definitions(root) {
  if (!indexes.has(root)) indexes.set(root, Map.groupBy(sourceFiles(root).flatMap(definitionsOf), ({ name }) => name));
  return indexes.get(root);
}

const PLAIN_BASES = new Set(["object", "ABC", "Exception", "Generic", "Protocol", "RuntimeError", "ValueError"]);

// False when a class inherits something that is not in the wheel, such as pydantic's BaseModel.
export function isSelfContained(root, name, visited = new Set()) {
  if (visited.has(name) || PLAIN_BASES.has(name)) return true;
  visited.add(name);
  const found = definitions(root).get(name);
  return Boolean(found) && found.every(({ bases, decorated }) =>
    !decorated && bases !== null && bases.every((base) => isSelfContained(root, base, visited)));
}

function bodyOf({ lines, at }) {
  const indent = indentOf(lines[at]);
  const end = lines.findIndex((line, index) => index > at && line.trim() && indentOf(line) <= indent && !/^\s*[)\]#]/.test(line));
  return lines.slice(at, end < 0 ? undefined : end).join("\n");
}

// Classes named `type` and everything that inherits from them.
function family(root, type) {
  const classes = [...definitions(root).values()].flat().filter(({ kind }) => kind === "class");
  const names = new Set([type]);
  for (let before = 0; before < names.size;) {
    before = names.size;
    for (const { name, bases } of classes) if (bases?.some((base) => names.has(base))) names.add(name);
  }
  return classes.filter(({ name }) => names.has(name));
}

// True when an object of this type can have a member that its class does not show: a subclass has it,
// or the class sets its attributes while it runs.
export function canHaveMember(root, type, member) {
  if (!isSelfContained(root, type)) return true;
  const defines = new RegExp(String.raw`\bdef\s+${member}\b|^\s*(?:self\.)?${member}\s*[:=]`, "m");
  return family(root, type).some((definition) => {
    const body = bodyOf(definition);
    return defines.test(body) || /\bsetattr\(\s*(?:self|cls)|\b__setattr__\b|\b__dict__\b|\b__getattr/.test(body);
  });
}

// pandas, polars and xarray let other packages add something like `df.spatial`.
export const allowsAccessors = (root) =>
  [...definitions(root).keys()].some((name) => /^register_\w*(?:accessor|namespace)$/.test(name));
