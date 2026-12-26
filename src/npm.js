import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { Problem } from "./problem.js";

/**
 * npm prepares a dependency that comes from a Git address by running its
 * scripts, whatever we ask. A project's .npmrc can also name any program as
 * its Git. So npm gets a Git that doesn't exist.
 */
const NO_GIT = `--git=${path.join(import.meta.dirname, "no-git")}`;

/** Downloads that still exist, so they can be deleted if we're interrupted. */
const downloads = new Set();
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])) {
  process.once(signal, () => {
    downloads.forEach(remove);
    process.exit(130);
  });
}

const NAME = /^(@[a-z0-9~_][a-z0-9._~-]*\/)?[a-z0-9~_][a-z0-9._~-]*$/i;
// A range or a tag. Not a folder, an address or an npm option.
const WANTED = /^[\w.*^~<>=][\w.*^~<>=|+ -]*$/;

export const isPackageName = (/** @type {string} */ name) => NAME.test(name) && name.length < 215;

/**
 * Run npm's own script with Node, not through a shell. Names and versions can
 * come from a package.json we don't trust, and a shell could run part of one.
 */
function npmScript() {
  const beside = path.dirname(process.execPath);
  const places = [
    process.env.npm_execpath,
    path.join(beside, "node_modules/npm/bin/npm-cli.js"),
    path.join(beside, "../lib/node_modules/npm/bin/npm-cli.js"),
    // An empty or relative entry would mean the project's own folder.
    ...(process.env.PATH ?? "").split(path.delimiter).flatMap((folder) => {
      if (!path.isAbsolute(folder) || folder.includes("node_modules")) return [];
      try {
        const real = fs.realpathSync(path.join(folder, "npm"));
        return [real, path.join(folder, "node_modules/npm/bin/npm-cli.js")];
      } catch {
        return [];
      }
    }),
  ];
  const found = places.find((file) => file?.endsWith("npm-cli.js") && fs.existsSync(file));
  if (!found) throw new Problem("Couldn't find npm. It normally comes with Node.js.");
  return found;
}

/** @param {string[]} words @param {string} cwd @returns {Promise<string>} */
function npm(words, cwd) {
  return new Promise((resolve, reject) => {
    const options = { cwd, maxBuffer: 1 << 28, windowsHide: true };
    execFile(process.execPath, [npmScript(), ...words, NO_GIT], options, (error, stdout, stderr) => {
      // "npm outdated" fails when something is outdated, and prints it anyway.
      if (error && !(words[0] === "outdated" && stdout.trim().startsWith("{"))) {
        const reason = stderr.split("\n").find((line) => /npm error (?!code)/.test(line));
        reject(new Problem(reason?.replace(/^npm error /, "") ?? `npm ${words[0]} failed`));
      } else {
        resolve(stdout);
      }
    });
  });
}

/**
 * Turn "zod", "zod@4" or "zod@next" into an exact version, with what it needs.
 * @returns {Promise<{version: string, engines?: Record<string, string>, peerDependencies?: Record<string, string>, peerDependenciesMeta?: Record<string, {optional?: boolean}>}>}
 */
export async function findRelease(/** @type {string} */ name, /** @type {string} */ wanted, /** @type {string} */ cwd) {
  if (!isPackageName(name)) throw new Problem(`"${name}" isn't a package name.`);
  if (!WANTED.test(wanted)) throw new Problem(`"${wanted}" isn't a version.`);
  const output = await npm(["view", `${name}@${wanted}`, "version", "engines", "peerDependencies", "peerDependenciesMeta", "--json"], cwd);
  if (!output.trim()) throw new Problem(`${name} has no version ${wanted}.`);
  const found = [JSON.parse(output)].flat();
  const releases = found.map((one) => (typeof one === "string" ? { version: one } : one));
  if (!releases.every(({ version }) => semver.valid(version))) throw new Problem(`${name} has a version that can't be read.`);
  return releases.sort((a, b) => semver.compare(a.version, b.version)).at(-1);
}

/** @returns {Promise<{name: string, latest: string}[]>} */
export async function findOutdated(/** @type {string} */ cwd) {
  const output = await npm(["outdated", "--json"], cwd);
  const found = Object.entries(output.trim() ? JSON.parse(output) : {});
  return found
    .map(([name, entry]) => ({ name, latest: [entry].flat()[0].latest }))
    .filter(({ name, latest }) => isPackageName(name) && latest);
}

/**
 * Download packages into a folder of their own. Nothing in them is run, since
 * --ignore-scripts stops install scripts and we only ever read the files.
 *
 * Git dependencies would be the exception. See NO_GIT.
 * @param {string[]} packages such as "zod@4.1.0"
 * @param {string} project
 */
export async function download(packages, project) {
  // The real path matters: Windows can hand out a shortened one here.
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "what-breaks-")));
  downloads.add(folder);
  try {
    fs.writeFileSync(path.join(folder, "package.json"), '{"private":true}');
    copyRegistrySettings(project, folder);
    await npm(
      ["install", ...packages, "--ignore-scripts", "--legacy-peer-deps", "--no-audit",
        "--no-fund", "--no-package-lock", "--omit=optional", "--loglevel=error"],
      folder,
    );
  } catch (error) {
    remove(folder);
    throw error;
  }
  return folder;
}

/** Private registries need the project's settings, but only those lines. */
function copyRegistrySettings(/** @type {string} */ project, /** @type {string} */ folder) {
  const file = path.join(project, ".npmrc");
  if (!fs.existsSync(file)) return;
  const kept = fs.readFileSync(file, "utf8").split(/\r?\n/)
    .filter((line) => /^\s*(@[^:=\s]+:)?registry\s*=|^\s*\/\/[^=]+:(_authToken|_auth|username|_password)\s*=/.test(line));
  fs.writeFileSync(path.join(folder, ".npmrc"), kept.join("\n"), { mode: 0o600 });
}

export function remove(/** @type {string} */ folder) {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  downloads.delete(folder);
}
