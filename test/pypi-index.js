import { createServer } from "node:http";
import { strToU8, zipSync } from "fflate";

// A tiny PyPI, so the tests cover real downloads without network access.
export async function startIndex(packages) {
  const downloads = new Map();
  const pages = new Map();
  for (const { name, version, files, status = "active", yanked = false } of packages) {
    const page = pages.get(name) ?? { name, "project-status": { status }, files: [] };
    pages.set(name, page);
    const filename = files ? `${name.replaceAll("-", "_")}-${version}-py3-none-any.whl` : `${name}-${version}.tar.gz`;
    const content = files ? zipSync(Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)]))) : new Uint8Array();
    downloads.set(`/files/${filename}`, content);
    page.files.push({ filename, url: `../../files/${filename}`, size: content.length, yanked });
  }
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Basic ${btoa("reader:secret")}`) {
      response.statusCode = 401;
      return response.end();
    }
    if (downloads.has(request.url)) return response.end(downloads.get(request.url));
    const page = pages.get(request.url.match(/^\/simple\/([^/]+)\/$/)?.[1]);
    if (!page) {
      response.statusCode = 404;
      return response.end();
    }
    return response.end(JSON.stringify(page));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://reader:secret@127.0.0.1:${server.address().port}/simple`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
