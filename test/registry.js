import http from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** @typedef {{[file: string]: string}} Files */

/** Pack files the way npm does: a compressed tar with everything in package/. */
function pack(/** @type {Files} */ files) {
  const parts = Object.entries(files).flatMap(([name, text]) => {
    const body = Buffer.from(text);
    const head = Buffer.alloc(512);
    head.write(`package/${name}`, 0);
    head.write("0000644\0", 100);
    head.write("0000000\0", 108);
    head.write("0000000\0", 116);
    head.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    head.write("00000000000\0", 136);
    head.write("        0", 148);
    head.write("ustar\u000000", 257);
    const sum = head.reduce((total, byte) => total + byte, 0);
    head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return [head, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** A small npm registry, so the tests need no internet and never change. */
export async function startRegistry() {
  /** @type {Map<string, Map<string, {manifest: any, tarball: Buffer}>>} */
  const packages = new Map();
  /** @type {{url: string, authorization?: string}[]} */
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = decodeURIComponent(request.url ?? "/");
    requests.push({ url, authorization: request.headers.authorization });
    const [, name, version] = url.match(/^\/((?:@[^/]+\/)?[^/]+)(?:\/-\/(.+)\.tgz)?$/) ?? [];
    const versions = packages.get(name);
    if (!versions) return response.writeHead(404).end("{}");
    if (version) return response.end(versions.get(version)?.tarball);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      name,
      "dist-tags": { latest: [...versions.keys()].at(-1) },
      versions: Object.fromEntries([...versions].map(([key, { manifest }]) => [key, manifest])),
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const address = `http://127.0.0.1:${port}/`;
  return {
    address,
    requests,
    add(/** @type {string} */ name, /** @type {string} */ version, /** @type {Files} */ files, more = {}) {
      const manifest = { name, version, ...more };
      const tarball = pack({ "package.json": JSON.stringify(manifest), ...files });
      const dist = {
        tarball: `${address}${name}/-/${version}.tgz`,
        integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
      };
      const versions = packages.get(name) ?? new Map();
      packages.set(name, versions.set(version, { manifest: { ...manifest, dist }, tarball }));
    },
    stop: () => server.close(),
  };
}
