import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRegistry } from "./registry.js";

const BIN = path.resolve(import.meta.dirname, "../bin/what-breaks.js");

/** Install packages by hand, run the real command, and read what it prints. */
export async function createWorld() {
  const registry = await startRegistry();
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-test-")));
  let count = 0;

  return {
    registry,
    folder,
    /** @param {{[name: string]: string}} installed @param {{[file: string]: string}} files */
    project(installed, files, manifest = {}) {
      const root = path.join(folder, `project-${count += 1}`);
      const write = (/** @type {string} */ name, /** @type {string} */ text) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
      };
      write("package.json", JSON.stringify({ name: "project", dependencies: installed, ...manifest }));
      write(".npmrc", `registry=${registry.address}\n`);
      for (const [name, text] of Object.entries(files)) write(name, text);
      return root;
    },
    /** @param {string} root @param {string[]} words */
    run(root, ...words) {
      const downloads = fs.mkdtempSync(path.join(folder, "downloads-"));
      const env = {
        ...process.env, TEMP: downloads, TMP: downloads, TMPDIR: downloads,
        npm_config_cache: path.join(folder, "cache"), npm_config_update_notifier: "false",
      };
      return new Promise((/** @type {(result: {code: number, out: string, error: string, left: string[]}) => void} */ resolve) => {
        execFile(process.execPath, [BIN, ...words], { cwd: root, env }, (error, out, stderr) => {
          const left = fs.readdirSync(downloads).filter((name) => name.startsWith("what-breaks-"));
          resolve({ code: Number(error?.code ?? 0), out, error: stderr, left });
        });
      });
    },
    async json(/** @type {string} */ root, /** @type {string[]} */ ...words) {
      const { out, error } = await this.run(root, "--json", ...words);
      if (!out) throw new Error(error);
      return JSON.parse(out);
    },
    stop() {
      registry.stop();
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** The files a package would have in node_modules. */
export function put(/** @type {string} */ name, /** @type {any} */ manifest, /** @type {{[file: string]: string}} */ files) {
  const all = { "package.json": JSON.stringify({ name, ...manifest }), ...files };
  return Object.fromEntries(Object.entries(all).map(([file, text]) => [`node_modules/${name}/${file}`, text]));
}

export const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler", target: "es2022" },
});

/** Where the findings are, as "title @ file:line". */
export function lines(/** @type {string} */ root, /** @type {any[]} */ findings) {
  return findings.flatMap(({ title, places }) => places.map((/** @type {any} */ place) =>
    `${title} @ ${path.relative(root, place.file).replaceAll("\\", "/")}:${place.line}`)).sort();
}
