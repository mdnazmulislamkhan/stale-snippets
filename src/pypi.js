import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unzipSync } from "fflate";

const TIMEOUT_MS = 180_000;
const MAX_WHEEL_BYTES = 200 * 1024 * 1024;
const SOURCE = /(?:\.pyi?|\/py\.typed)$/;
const COMPILED = /\.(?:so|pyd)$/;

export const normalizeName = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");

const release = (version) => version.match(/^\d+(?:\.\d+)*/)?.[0].split(".").map(Number) ?? [];
const isStable = (version) => /^\d+(?:\.\d+)*(?:\.post\d+)?$/.test(version);

function compare(a, b) {
  const [left, right] = [release(a), release(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  }
  return 0;
}

const startsWith = (version, prefix) => prefix.every((part, i) => (release(version)[i] ?? 0) === part);

function meets(version, clause) {
  const [, operator, wanted] = clause.match(/^(===?|~=|!=|<=|>=|<|>)\s*(\S+)$/);
  const order = compare(version, wanted);
  switch (operator) {
    case "~=": return order >= 0 && startsWith(version, release(wanted).slice(0, -1));
    case "!=": return wanted.endsWith(".*") ? !startsWith(version, release(wanted)) : order !== 0;
    case "<=": return order <= 0;
    case ">=": return order >= 0;
    case "<": return order < 0;
    case ">": return order > 0;
    default: return wanted.endsWith(".*") ? startsWith(version, release(wanted)) : version === wanted || (isStable(wanted) && order === 0);
  }
}

// The version pip would install: the newest one that fits, and a pre-release only if it is asked
// for by name or there is nothing else.
export function chooseVersion(versions, range) {
  const clauses = range === "latest" ? [] : range.split(",").map((clause) => clause.trim()).filter(Boolean);
  const fitting = versions.filter((version) => clauses.every((clause) => meets(version, clause))).sort(compare);
  return fitting.findLast(isStable) ?? fitting.at(-1);
}

// The index pip uses, with the login that a private index can have in its URL.
function readIndex() {
  const url = new URL((process.env.PIP_INDEX_URL || "https://pypi.org/simple").replace(/\/*$/, "/"));
  const login = [url.username, url.password].map(decodeURIComponent).join(":");
  url.username = url.password = "";
  return { url, authorization: login === ":" ? null : `Basic ${Buffer.from(login).toString("base64")}` };
}

async function get(index, url, headers = {}) {
  const login = index.authorization && url.origin === index.url.origin ? { authorization: index.authorization } : {};
  const response = await fetch(url, { headers: { ...headers, ...login }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok && response.status !== 404) throw new Error(`${url.host} answered ${response.status}`);
  return response.ok ? response : null;
}

const isWheel = ({ filename }) => filename.endsWith(".whl");
const versionOf = ({ filename }) =>
  (isWheel({ filename }) ? filename.split("-")[1] : filename.replace(/\.(?:tar\.\w+|tgz|zip)$/, "").split("-").at(-1));

// The Python files are the same in every wheel of a version, so the smallest download will do.
function chooseWheel(files) {
  return files.filter(isWheel).sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
}

function unpack(wheel, root) {
  const partial = `${root}.partial-${process.pid}`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  const write = (name, content) => {
    const target = path.join(partial, name.replace(/^[^/]+\.data\/(?:purelib|platlib)\//, ""));
    if (!target.startsWith(partial + path.sep)) return;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const compiled = [];
  const sources = unzipSync(wheel, {
    filter: ({ name }) => {
      if (COMPILED.test(name)) compiled.push(name);
      return SOURCE.test(name);
    },
  });
  for (const [name, content] of Object.entries(sources)) write(name, content);
  // Only the name matters: it tells that the module exists and cannot be read.
  for (const name of compiled) write(name, "");
  rmSync(root, { recursive: true, force: true });
  renameSync(partial, root);
}

// Downloads one wheel and keeps its Python files. Nothing in it is run, and its dependencies are left out.
export async function fetchDistribution(storeDir, name, range = "latest") {
  const failed = (reason) => ({ name, range, status: "failed", reason });
  try {
    const index = readIndex();
    const pageUrl = new URL(`${name}/`, index.url);
    const page = await get(index, pageUrl, { accept: "application/vnd.pypi.simple.v1+json" });
    if (!page) return { name, range, status: "missing" };
    const { files, "project-status": projectStatus } = await page.json();
    const offered = files.filter((file) => !file.yanked);
    const version = chooseVersion([...new Set(offered.map(versionOf))].filter((text) => /^\d/.test(text)), range);
    if (!version) return { name, range, status: "missing-version" };

    const root = path.join(storeDir, "pypi", `${name}@${version}`);
    if (!existsSync(root)) {
      const wheel = chooseWheel(offered.filter((file) => versionOf(file) === version));
      if (!wheel) return failed(`version ${version} has no wheel`);
      if (wheel.size > MAX_WHEEL_BYTES) return failed(`its smallest wheel has ${Math.round(wheel.size / 1024 / 1024)} MB`);
      const download = await get(index, new URL(wheel.url, pageUrl));
      if (!download) return failed(`${wheel.filename} is gone from the index`);
      unpack(new Uint8Array(await download.arrayBuffer()), root);
    }
    const deprecated = ["archived", "deprecated"].includes(projectStatus?.status) && `it is marked as ${projectStatus.status} on PyPI`;
    return { name, range, status: "ok", version, deprecated, root };
  } catch (error) {
    return failed(error.cause?.message || error.message);
  }
}
