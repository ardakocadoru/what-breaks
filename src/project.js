import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { Problem } from "./problem.js";

/** @typedef {{options: ts.CompilerOptions, files: string[], strict: boolean}} Group */

const SOURCE = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIPPED = ["**/node_modules", "**/dist", "**/build", "**/out", "**/coverage", "**/.*", "**/*.min.js"];
const TEMPLATES = [".vue", ".svelte", ".astro", ".mdx"];

/** @returns {any} */
export function readJson(/** @type {string} */ file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

export function packageFolder(/** @type {string} */ root, /** @type {string} */ name) {
  // Look upwards too, since a workspace keeps shared packages at the top.
  for (let folder = root; ; folder = path.dirname(folder)) {
    const found = path.join(folder, "node_modules", name);
    if (fs.existsSync(path.join(found, "package.json"))) return found;
    if (folder === path.dirname(folder)) return undefined;
  }
}

export function installed(/** @type {string} */ root, /** @type {string} */ name) {
  const folder = packageFolder(root, name);
  return folder && readJson(path.join(folder, "package.json"));
}

/** "a/b" is in package "a", "@a/b/c" is in "@a/b", "./a" isn't in one. */
export function packageOf(/** @type {string} */ specifier) {
  if (/^[./#]|^[a-z]+:|^\w:/i.test(specifier)) return undefined;
  const parts = specifier.split("/");
  return parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

/** The DefinitelyTyped package for another one: "@a/b" has "@types/a__b". */
export function typesPackage(/** @type {string} */ name) {
  return `@types/${name.replace(/^@/, "").replace("/", "__")}`;
}

export function openProject(/** @type {string} */ folder) {
  const root = fs.realpathSync.native(folder);
  const manifest = readJson(path.join(root, "package.json"));
  if (!manifest) throw new Problem("There's no package.json here. Run this in your project's folder.");
  if (fs.existsSync(path.join(root, ".pnp.cjs"))) {
    throw new Problem("Yarn's Plug'n'Play isn't supported yet. This needs a node_modules folder.");
  }
  const groups = readConfigs(root);
  const covered = new Set(groups.flatMap((group) => group.files));
  const every = list(root, SOURCE);
  // Tests and scripts are often left out of tsconfig.json, but they break too.
  const loose = every.filter((file) => !covered.has(file));
  const base = groups[0]?.options ?? {};
  for (const [files, strict] of /** @type {const} */ ([
    [loose.filter((file) => /\.[mc]?tsx?$/.test(file)), true],
    [loose.filter((file) => /\.[mc]?jsx?$/.test(file)), false],
  ])) {
    if (files.length) groups.push({ options: prepare({ ...base, allowJs: true, checkJs: true }), files, strict });
  }
  return {
    root,
    manifest,
    groups,
    files: groups.flatMap((group) => group.files),
    templates: list(root, TEMPLATES),
  };
}

function list(/** @type {string} */ root, /** @type {string[]} */ extensions) {
  return ts.sys.readDirectory(root, extensions, SKIPPED).map((file) => path.normalize(file));
}

/** @returns {Group[]} */
function readConfigs(/** @type {string} */ root) {
  const start = ["tsconfig.json", "jsconfig.json"].map((name) => path.join(root, name)).find(fs.existsSync);
  /** @type {Group[]} */
  const groups = [];
  const queue = start ? [start] : [];
  const seen = new Set();
  while (queue.length) {
    const file = /** @type {string} */ (queue.shift());
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    const config = ts.getParsedCommandLineOfConfigFile(file, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic() {},
    });
    if (!config) throw new Problem(`Couldn't read ${path.relative(root, file)}.`);
    for (const reference of config.projectReferences ?? []) {
      queue.push(path.normalize(ts.resolveProjectReferencePath(reference)));
    }
    const taken = new Set(groups.flatMap((group) => group.files));
    const files = config.fileNames.map((name) => path.normalize(name))
      .filter((name) => !taken.has(name) && !name.includes(`${path.sep}node_modules${path.sep}`));
    if (files.length) {
      const options = prepare({ ...config.options, checkJs: config.options.allowJs });
      const strict = Boolean(config.options.checkJs) || files.every((name) => /\.[mc]?tsx?$/.test(name));
      groups.push({ options, files, strict });
    }
  }
  return groups;
}

/** @returns {ts.CompilerOptions} */
function prepare(/** @type {ts.CompilerOptions} */ options) {
  const old = options.moduleResolution === undefined || options.moduleResolution === ts.ModuleResolutionKind.Classic;
  return {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.Preserve,
    // TypeScript 6 no longer includes every @types package unless asked.
    types: ["*"],
    ...options,
    ...(old && !isNodeModule(options.module) ? { moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["node"] } : {}),
    ...(old && options.module === ts.ModuleKind.CommonJS ? { module: ts.ModuleKind.CommonJS } : {}),
    noEmit: true,
    skipLibCheck: true,
    composite: false,
    incremental: false,
    declaration: false,
    tsBuildInfoFile: undefined,
    ignoreDeprecations: "6.0",
  };
}

const isNodeModule = (/** @type {ts.ModuleKind | undefined} */ kind) =>
  kind !== undefined && kind >= ts.ModuleKind.Node16 && kind <= ts.ModuleKind.NodeNext;
