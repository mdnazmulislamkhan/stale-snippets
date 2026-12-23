#!/usr/bin/env node
import { parseArgs } from "node:util";
import { run } from "./index.js";
import { defaultStoreDir } from "./store.js";

const USAGE = `Usage: stale-snippets [options] <file or directory>...

Checks the JavaScript and TypeScript examples in Markdown files against the
published types of the npm packages they import.

Options:
  --strict       exit with 1 for warnings too
  --json         print the result as JSON
  --cache <dir>  where downloaded packages are kept (default: ${defaultStoreDir()})
  -h, --help     show this help

Exit codes: 0 nothing found, 1 problems found, 2 the check could not be completed`;

function fail(message) {
  console.error(`stale-snippets: ${message}`);
  process.exit(2);
}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        strict: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        cache: { type: "string", default: defaultStoreDir() },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return fail(error.message);
  }
}

function print({ snippets, packages, problems, unchecked }) {
  let file;
  for (const problem of problems) {
    if (problem.file !== file) console.log(`${file ? "\n" : ""}${(file = problem.file)}`);
    console.log(`  ${problem.line}  ${problem.severity}  ${problem.message}  ${problem.rule}`);
  }
  const errors = problems.filter((problem) => problem.severity === "error").length;
  if (problems.length) console.log();
  console.log(`${snippets} snippets, ${packages} packages: ${errors} errors, ${problems.length - errors} warnings`);
  for (const { name, reason } of unchecked) console.error(`could not check ${name}: ${reason}`);
}

const { values, positionals } = parse();
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!positionals.length) fail("give at least one Markdown file or directory (see --help)");

const result = await run(positionals, values.cache).catch((error) => fail(error.message));
if (values.json) console.log(JSON.stringify(result, null, 2));
else print(result);

const failed = result.problems.some((problem) => values.strict || problem.severity === "error");
process.exitCode = failed ? 1 : result.unchecked.length ? 2 : 0;
