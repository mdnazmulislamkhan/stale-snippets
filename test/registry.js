import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

// A tiny npm registry, so the tests cover real `npm view` and `npm install` calls without network access.
export async function startRegistry(packages) {
  const root = mkdtempSync(path.join(tmpdir(), "stale-snippets-registry-"));
  const tarballs = new Map();
  const versionsOf = new Map();
  for (const { files, ...manifest } of packages) {
    const id = `${manifest.name.replace("/", "+")}-${manifest.version}`;
    const directory = path.join(root, id);
    for (const [name, content] of Object.entries({ ...files, "package.json": JSON.stringify(manifest) })) {
      const target = path.join(directory, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", root], { cwd: directory, encoding: "utf8" }).trim();
    tarballs.set(`/${id}.tgz`, readFileSync(path.join(root, tarball)));
    versionsOf.set(manifest.name, [...(versionsOf.get(manifest.name) ?? []), { ...manifest, id }]);
  }

  const server = createServer((request, response) => {
    const url = decodeURIComponent(request.url);
    if (tarballs.has(url)) return response.end(tarballs.get(url));
    const versions = versionsOf.get(url.slice(1));
    if (!versions) {
      response.statusCode = 404;
      return response.end('{"error":"Not found"}');
    }
    const base = `http://${request.headers.host}`;
    return response.end(JSON.stringify({
      name: url.slice(1),
      "dist-tags": { latest: versions.at(-1).version },
      versions: Object.fromEntries(versions.map(({ id, ...manifest }) =>
        [manifest.version, { ...manifest, dist: { tarball: `${base}/${id}.tgz` } }])),
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    root,
    close() {
      server.close();
      server.closeAllConnections();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
