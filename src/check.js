import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";

const OPTIONS = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  allowJs: true,
  checkJs: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  allowImportingTsExtensions: true,
  types: [],
};

// Provided by a runtime or a project alias, so npm has nothing useful to say about them.
const NOT_FROM_NPM = new Set([
  ...builtinModules, "bun", "k6", "vscode",
  "@prisma/client", // generated from the project's own schema
  "app", "components", "config", "hooks", "lib", "pages", "src", "types", "utils",
]);

const NO_EXPORT = new Set([2305, 2614, 2724]);
const NO_DEFAULT_EXPORT = new Set([1192, 2613]);
const NO_MEMBER = new Set([2339, 2551, 2694]);
const NO_OPTION = new Set([2353, 2561]);
const DEPRECATED = new Set([6385, 6387]);

const COUNTEREXAMPLE = /[❌🚫⛔]|\b(?:before|deprecated|old|legacy|previously|wrong|incorrect|bad|avoid|don['’]t|do not|never|removed|no longer)\b/iu;

const PLACEHOLDER = /^(?:@(?:acme|app|example|repo|scope|todo|ui|workspace|(?:my|your)?-?(?:org|company|team))\/|(?:my|your|some|example)-)/;

export function packageName(specifier) {
  if (!/^(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9][\w.-]*(?:\/|$)/i.test(specifier)) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return NOT_FROM_NPM.has(name) || PLACEHOLDER.test(specifier) ? null : name;
}

export function importedPackages(snippet) {
  const { importedFiles } = ts.preProcessFile(snippet.code, true, true);
  return [...new Set(importedFiles.map((file) => packageName(file.fileName)).filter(Boolean))];
}

// Documents show old code on purpose in migration notes and "don't do this" examples.
function isCounterexample(snippet, line) {
  const above = snippet.code.split("\n").slice(0, line + 1).reverse();
  const comment = above.find((text) => /(?:^|\s)\/[/*]|^\s*\*/.test(text)) ?? "";
  return COUNTEREXAMPLE.test(comment) || COUNTEREXAMPLE.test(snippet.intro);
}

const owners = new Map();

// "name@version" of the package a declaration file belongs to, or null for everything else.
function owner(fileName) {
  const at = fileName.lastIndexOf("/node_modules/");
  if (at < 0 || !fileName.endsWith("ts")) return null;
  const rest = fileName.slice(at + "/node_modules/".length).split("/");
  const name = rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  if (name === "typescript" || name === "@types/node") return null;
  const manifest = `${fileName.slice(0, at)}/node_modules/${name}/package.json`;
  if (!owners.has(manifest)) owners.set(manifest, `${name}@${JSON.parse(readFileSync(manifest, "utf8")).version}`);
  return owners.get(manifest);
}

function ownerOfType(type) {
  const symbol = type.aliasSymbol ?? type.getSymbol();
  const declaration = symbol?.declarations?.[0];
  return declaration ? owner(declaration.getSourceFile().fileName) : null;
}

const isGlobal = (node) =>
  ts.isGlobalScopeAugmentation(node) || (ts.isSourceFile(node) && !ts.isExternalModule(node));

const baseTypes = (type) => {
  const declared = type.target ?? type;
  return declared.isClassOrInterface() ? declared.getBaseTypes() ?? [] : [];
};

const inherits = (type, symbol) => baseTypes(type).some((base) => base.getSymbol() === symbol || inherits(base, symbol));

// Plugins and applications add members to global interfaces (Chai.Assertion) and to empty ones
// (Express.Request), so a missing member there proves nothing.
function isOpenForExtension(type) {
  const declarations = type.getSymbol()?.declarations ?? [];
  return declarations.some((node) => ts.isInterfaceDeclaration(node)
    && (Boolean(closest(node, isGlobal)) || (!node.members.length && !node.heritageClauses)))
    || baseTypes(type).some(isOpenForExtension);
}

function nodeAt(sourceFile, position) {
  let found = sourceFile;
  const visit = (node) => {
    if (position >= node.getStart(sourceFile) && position < node.end) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sourceFile);
  return found;
}

function closest(node, test) {
  while (node && !test(node)) node = node.parent;
  return node;
}

// `res.items || res.body.items` supports two versions of a package on purpose.
function isFeatureTest(node) {
  return Boolean(closest(node, (n) => ts.isIfStatement(n.parent ?? n) && n.parent.expression === n
    || ts.isConditionalExpression(n)
    || ts.isBinaryExpression(n) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)));
}

const suggestion = (diagnostic) =>
  ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n").match(/Did you mean (?:to write )?'([^']+)'/)?.[1];

// Matchers such as toBeInTheDocument() are added to expect() by separate packages.
const isAssertion = (target) => /^expect\b/.test(target.getText());

// An event target typed as a general Object3D is often a Mesh, so `.material` is fine there.
function isOnSubtype(type, property, program) {
  const checker = program.getTypeChecker();
  const pkg = ownerOfType(type);
  return pkg !== null && program.getSourceFiles()
    .filter((file) => owner(file.fileName) === pkg)
    .map((file) => checker.getSymbolAtLocation(file))
    .flatMap((module) => (module ? checker.getExportsOfModule(module) : []))
    .map((symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol))
    .filter((symbol) => symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface))
    .map((symbol) => checker.getDeclaredTypeOfSymbol(symbol))
    .some((candidate) => checker.getPropertyOfType(candidate, property) && inherits(candidate, type.getSymbol()));
}

function shorten(code) {
  const line = code.replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}

const unknownOption = (name, didYouMean, pkg) =>
  ({ rule: "unknown-option", message: `'${name}' is not a known option${didYouMean} (${pkg})` });

// What the package's own @deprecated tag says to use instead.
function adviceIn({ file, start, length }) {
  const advice = file.text.slice(start, start + length).match(/@deprecated\s+([^\n]*)/)?.[1].replace(/\s*\*\/.*$/, "").trim();
  return advice ? `: ${advice}` : "";
}

function describe(diagnostic, sourceFile, program, packages) {
  const checker = program.getTypeChecker();
  const node = nodeAt(sourceFile, diagnostic.start);
  const name = node.getText(sourceFile);
  const hint = suggestion(diagnostic);
  const didYouMean = hint ? `, did you mean '${hint}'?` : "";
  const label = (specifier) => {
    const pkg = packages.get(packageName(specifier));
    return pkg?.status === "ok" ? `${pkg.name}@${pkg.version}` : null;
  };

  const statement = closest(node, (n) => ts.isImportDeclaration(n) || ts.isExportDeclaration(n));
  const specifier = statement?.moduleSpecifier?.text;
  if (specifier && (NO_EXPORT.has(diagnostic.code) || NO_DEFAULT_EXPORT.has(diagnostic.code))) {
    const pkg = label(specifier);
    if (!pkg) return null;
    const what = NO_DEFAULT_EXPORT.has(diagnostic.code) ? "default export" : `export '${name}'`;
    return { rule: "missing-export", message: `'${specifier}' has no ${what}${didYouMean} (${pkg})` };
  }

  if (NO_MEMBER.has(diagnostic.code)) {
    const parent = node.parent;
    const target = ts.isPropertyAccessExpression(parent) ? parent.expression : ts.isQualifiedName(parent) ? parent.left : null;
    if (!target || isFeatureTest(parent) || isAssertion(target)) return null;
    const type = checker.getTypeAtLocation(target);
    if (type.isUnion() || isOpenForExtension(type) || isOnSubtype(type, name, program)) return null;
    const symbol = checker.getSymbolAtLocation(target);
    const resolved = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const file = resolved?.declarations?.[0]?.getSourceFile().fileName;
    const pkg = ownerOfType(type) ?? (ts.isQualifiedName(parent) && file ? owner(file) : null);
    return pkg && { rule: "missing-member", message: `'${name}' does not exist on '${shorten(target.getText(sourceFile))}'${didYouMean} (${pkg})` };
  }

  if (NO_OPTION.has(diagnostic.code)) {
    const literal = closest(node, ts.isObjectLiteralExpression);
    const type = literal && checker.getContextualType(literal);
    const pkg = type && [type, ...(type.isUnionOrIntersection() ? type.types : [])].map(ownerOfType).find(Boolean);
    return pkg ? unknownOption(name, didYouMean, pkg) : null;
  }

  if (DEPRECATED.has(diagnostic.code)) {
    const tag = diagnostic.relatedInformation?.[0];
    const pkg = tag?.file && owner(tag.file.fileName);
    return pkg ? { rule: "deprecated", message: `'${name}' is deprecated${adviceIn(tag)} (${pkg})` } : null;
  }
  return null;
}

function importProblems(snippet, sourceFile, packages, resolve) {
  const problems = [];
  for (const file of ts.preProcessFile(snippet.code, true, true).importedFiles) {
    const name = packageName(file.fileName);
    const pkg = packages.get(name);
    if (!pkg) continue;
    const { line } = sourceFile.getLineAndCharacterOfPosition(file.pos);
    const add = (rule, message) => problems.push({ line, rule, message });
    if (pkg.status === "missing") {
      // A scoped name can be a private package, so the reader has to decide.
      add(name.startsWith("@") ? "not-on-npm" : "missing-package", `'${name}' is not on npm`);
    } else if (pkg.status === "missing-version") {
      add("missing-version", `'${name}' has no version matching ${pkg.range}, which this file asks for`);
    } else if (pkg.status === "ok") {
      if (pkg.deprecated) add("deprecated", `the package ${name}@${pkg.version} is deprecated: ${pkg.deprecated}`);
      if (file.fileName !== name && !resolve(file.fileName) && !existsInPackage(pkg, file.fileName)) {
        add("missing-path", `'${file.fileName}' cannot be imported (${name}@${pkg.version})`);
      }
    }
  }
  return problems;
}

// Stylesheets, wasm and other non-code files that the package exposes.
function existsInPackage(pkg, specifier) {
  const directory = path.join(pkg.root, "node_modules", pkg.name);
  const subpath = specifier.slice(pkg.name.length + 1);
  const { exports } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  if (!exports) {
    return ["", ".js", ".cjs", ".mjs", "/index.js"].some((end) => existsSync(path.join(directory, subpath + end)));
  }
  return Object.keys(exports).some((key) => {
    const [head, tail] = key.split("*");
    const wanted = `./${subpath}`;
    return tail === undefined ? key === wanted : wanted.startsWith(head) && wanted.endsWith(tail);
  });
}

// The registry reuses parsed library files between programs. It looks files up by name, so the
// names of snippets have to be unique across programs.
const documentRegistry = ts.createDocumentRegistry();
let programs = 0;

const UNRESOLVED = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.Instantiable;

function accepts(type, property, checker) {
  if (type.flags & UNRESOLVED) return true;
  if (type.isUnionOrIntersection()) return type.types.some((part) => accepts(part, property, checker));
  if (!(type.flags & ts.TypeFlags.Object)) return false;
  return checker.getIndexInfosOfType(type).length > 0
    || !checker.getPropertiesOfType(type).length
    || Boolean(checker.getPropertyOfType(type, property));
}

// TypeScript stops at the first bad argument of a call, and in a page example that is often
// something like getElementById() returning a general element. So options are compared here.
function optionProblems(sourceFile, checker) {
  const problems = [];
  const visit = (node) => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
    const callee = checker.getTypeAtLocation(node.expression);
    const signatures = ts.isNewExpression(node) ? callee.getConstructSignatures() : callee.getCallSignatures();
    const declaration = signatures[0]?.declaration;
    const pkg = declaration && owner(declaration.getSourceFile().fileName);
    if (!pkg) return;
    node.arguments?.forEach((argument, index) => {
      if (!ts.isObjectLiteralExpression(argument)) return;
      const types = signatures.map(({ parameters }) => parameters[index] && checker.getTypeOfSymbol(parameters[index]));
      if (types.includes(undefined)) return;
      for (const property of argument.properties) {
        if (!property.name || ts.isComputedPropertyName(property.name)) continue;
        if (types.some((type) => accepts(type, property.name.text, checker))) continue;
        problems.push({
          line: sourceFile.getLineAndCharacterOfPosition(property.name.getStart(sourceFile)).line,
          ...unknownOption(property.name.text, "", pkg),
        });
      }
    });
  };
  visit(sourceFile);
  return problems;
}

function createService(files, resolve) {
  return ts.createLanguageService({
    getCompilationSettings: () => OPTIONS,
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: (name) => {
      const text = files.get(name)?.code ?? ts.sys.readFile(name);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: (name) => files.has(name) || ts.sys.fileExists(name),
    readFile: (name) => files.get(name)?.code ?? ts.sys.readFile(name),
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    resolveModuleNameLiterals: (literals, from) => literals.map(({ text }) => ({
      resolvedModule: files.has(from) ? resolve(text) : ts.resolveModuleName(text, from, OPTIONS, ts.sys).resolvedModule,
    })),
  }, documentRegistry);
}

// Stays open so that the standard library is parsed once and shared by every other program.
let baseProgram;

// Checks snippets that import the same package versions in one TypeScript program.
export function checkSnippets(snippets, packages) {
  baseProgram ??= createService(new Map([["/__snippets__/empty.ts", { code: "" }]])).getProgram();
  const directory = `/__snippets__/${programs++}`;
  const files = new Map(snippets.map((snippet, index) => [`${directory}/${index}.${snippet.extension}`, snippet]));
  const resolve = (specifier) => {
    const pkg = packages.get(packageName(specifier));
    if (pkg?.status !== "ok") return undefined;
    return ts.resolveModuleName(specifier, path.join(pkg.root, "index.ts"), OPTIONS, ts.sys).resolvedModule;
  };
  const service = createService(files, resolve);
  const program = service.getProgram();
  const checker = program.getTypeChecker();
  const problems = [...files].flatMap(([fileName, snippet]) => {
    const sourceFile = program.getSourceFile(fileName);
    const found = importProblems(snippet, sourceFile, packages, resolve);
    const broken = service.getSyntacticDiagnostics(fileName).length > 0;
    for (const diagnostic of [...service.getSemanticDiagnostics(fileName), ...service.getSuggestionDiagnostics(fileName)]) {
      const problem = describe(diagnostic, sourceFile, program, packages);
      // In code that does not parse, only the import lines can be trusted.
      if (!problem || (broken && problem.rule !== "missing-export")) continue;
      found.push({ line: sourceFile.getLineAndCharacterOfPosition(diagnostic.start).line, ...problem });
    }
    if (!broken) found.push(...optionProblems(sourceFile, checker));
    return found
      .filter((problem) => !isCounterexample(snippet, problem.line))
      .map((problem) => ({ file: snippet.file, ...problem, line: snippet.line + problem.line }));
  });
  service.dispose();
  return problems;
}
