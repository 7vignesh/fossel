/**
 * Static file server for tests and measurements. Both builds go through it, so
 * they get the same compression, caching and protocol.
 *
 *   node scripts/serve.mjs <directory> <port>
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Quality 3 reproduces production transfer sizes to within a byte or so. */
export const brotli = (bytes) =>
  brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 3 } });

export const sizes = (bytes) => ({ raw: bytes.length, gzip: gzipSync(bytes).length, brotli: brotli(bytes).length });

/** The file a URL path maps to, or null. Never leaves `root`. */
export function resolveFile(root, pathname) {
  let file = resolve(root, `.${decodeURIComponent(pathname)}`);
  if (file !== root && !file.startsWith(root + sep)) return null;
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  return existsSync(file) ? file : null;
}

export function serve(directory, port = 0) {
  const root = resolve(directory);
  const cache = new Map();
  const server = createServer((request, response) => {
    const file = resolveFile(root, new URL(request.url, "http://localhost").pathname);
    if (!file) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    if (!cache.has(file)) cache.set(file, brotli(readFileSync(file)));
    response
      .writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "content-encoding": "br",
        "content-length": cache.get(file).length,
        "cache-control": "no-store",
      })
      .end(cache.get(file));
  });
  return new Promise((done) => {
    server.listen(port, "127.0.0.1", () =>
      done({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }),
    );
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await serve(process.argv[2], Number(process.argv[3]));
  console.log(`Serving ${process.argv[2]} at ${url}`);
}
