import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const NPM_TIMEOUT_MS = 180_000;

export function defaultStoreDir() {
  return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "stale-snippets");
}

async function npm(args, cwd) {
  try {
    const { stdout } = await run("npm", args, {
      cwd,
      timeout: NPM_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    return stdout;
  } catch (error) {
    const code = `${error.stdout}${error.stderr}`.match(/\b(E404|ETARGET)\b/)?.[1];
    const reason = error.killed ? "npm timed out" : error.stderr?.split("\n").find((line) => /^npm error (?!code )/.test(line));
    throw Object.assign(new Error(reason || error.message), { code });
  }
}

async function lookUp(name, range, cwd) {
  const json = await npm(["view", `${name}@${range}`, "name", "version", "deprecated", "--json"], cwd);
  if (!json.trim()) throw Object.assign(new Error("no matching version"), { code: "ETARGET" });
  return [JSON.parse(json)].flat().at(-1);
}

const typesPackage = (name) => `@types/${name.replace(/^@/, "").replace("/", "__")}`;

function shipsTypes(root, name) {
  const manifest = readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8");
  const { types, typings } = JSON.parse(manifest);
  return Boolean(types || typings) || /\.d\.[cm]?ts"/.test(manifest)
    || existsSync(path.join(root, "node_modules", name, "index.d.ts"));
}

async function install(root, name, version) {
  const partial = `${root}.partial-${process.pid}`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  writeFileSync(path.join(partial, "package.json"), '{"private":true}\n');
  // Packages are only read for their types, so their install scripts never run.
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--force"];
  await npm(["install", ...flags, `${name}@${version}`], partial);
  if (!shipsTypes(partial, name)) {
    await npm(["install", ...flags, typesPackage(name)], partial).catch((error) => {
      if (!error.code) throw error;
    });
  }
  rmSync(root, { recursive: true, force: true });
  renameSync(partial, root);
}

// Two version ranges can resolve to the same version while both are being fetched.
const installing = new Map();

function installOnce(root, name, version) {
  if (!installing.has(root)) installing.set(root, install(root, name, version));
  return installing.get(root);
}

// Each package gets its own directory, so examples with conflicting versions never affect each other.
export async function fetchPackage(storeDir, name, range = "latest") {
  mkdirSync(storeDir, { recursive: true });
  let found;
  try {
    found = await lookUp(name, range, storeDir);
  } catch (error) {
    if (!error.code) return { name, range, status: "failed", reason: error.message };
    if (range === "latest") return { name, range, status: "missing" };
    const exists = await lookUp(name, "latest", storeDir).then(() => true, () => false);
    return { name, range, status: exists ? "missing-version" : "missing" };
  }
  const root = path.join(storeDir, `${name.replace("/", "+")}@${found.version}`);
  try {
    if (!existsSync(root)) await installOnce(root, name, found.version);
  } catch (error) {
    return { name, range, status: "failed", reason: error.message };
  }
  return { name, range, status: "ok", version: found.version, deprecated: found.deprecated, root };
}
