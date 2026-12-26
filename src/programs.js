import path from "node:path";
import semver from "semver";
import ts from "typescript";
import { installed, packageOf, readJson, typesPackage } from "./project.js";

/** @typedef {{names: Set<string>, folder: string}} Swap The packages to take from another folder. */

const slashed = (/** @type {string} */ file) => file.replaceAll("\\", "/");
const canonical = (/** @type {string} */ file) =>
  ts.sys.useCaseSensitiveFileNames ? slashed(file) : slashed(file).toLowerCase();

export function isInside(/** @type {string} */ file, /** @type {string} */ folder) {
  return canonical(file).startsWith(`${canonical(folder)}/`);
}

/**
 * Look at each file once, however many times we compile. Checking forty
 * packages would otherwise ask the disk the same questions forty times.
 */
export function createReader() {
  /** @type {Map<string, any>} */
  const known = new Map();
  /** @type {<T>(kind: string, name: string, ask: () => T) => T} */
  function once(kind, name, ask) {
    const key = `${canonical(name)}|${kind}`;
    if (!known.has(key)) known.set(key, ask());
    return known.get(key);
  }
  return {
    /** @type {Partial<ts.CompilerHost>} */
    host: {
      fileExists: (name) => once("file", name, () => ts.sys.fileExists(name)),
      directoryExists: (name) => once("folder", name, () => ts.sys.directoryExists(name)),
      getDirectories: (name) => once("folders", name, () => ts.sys.getDirectories(name)),
      realpath: (name) => once("real", name, () => ts.sys.realpath?.(name) ?? name),
      readFile: (name) => once("text", name, () => ts.sys.readFile(name)),
      getSourceFile(name, languageOptions) {
        const settings = typeof languageOptions === "object"
          ? [languageOptions.languageVersion, languageOptions.impliedNodeFormat, languageOptions.jsDocParsingMode].join()
          : languageOptions;
        return once(`source ${settings}`, name, () => {
          const text = ts.sys.readFile(name);
          return text === undefined ? undefined : ts.createSourceFile(name, text, languageOptions, true);
        });
      },
    },
    /** Forget a folder we're about to delete. */
    forget(/** @type {string} */ folder) {
      for (const key of known.keys()) if (key.startsWith(`${canonical(folder)}/`)) known.delete(key);
    },
  };
}

/**
 * Compile the project's own files. With a swap, some packages come from the
 * folder we downloaded, as if they had been upgraded. Nothing on disk changes.
 * @param {string} root
 * @param {import("./project.js").Group} group
 * @param {ReturnType<typeof createReader>} reader
 * @param {Swap} [swap]
 */
export function compile(root, group, reader, swap) {
  const { options } = group;
  const host = Object.assign(ts.createCompilerHost(options), reader.host);
  const cache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, options);
  const directives = ts.createTypeReferenceDirectiveResolutionCache(root, host.getCanonicalFileName, options, cache.getPackageJsonInfoCache());
  const inDownload = swap && path.join(swap.folder, "_.ts");
  const inProject = path.join(root, "_.ts");

  /** Which folder should this import be looked up from? */
  function startingPoint(/** @type {string} */ name, /** @type {string} */ from) {
    if (!swap || !inDownload) return from;
    const isNew = swap.names.has(name) || swap.names.has(typesPackage(name));
    if (isInside(from, swap.folder)) {
      if (isNew) return from;
      // Share the project's copy when npm would, so types match up.
      const range = wants(from, name);
      const version = installed(root, name)?.version;
      if (version && (!range || semver.satisfies(version, range))) return inProject;
      return from;
    }
    if (!isNew) return from;
    // Other packages keep the old version if they don't accept the new one.
    if (slashed(from).includes("/node_modules/")) {
      const range = wants(from, name);
      const next = readJson(path.join(swap.folder, "node_modules", name, "package.json"))?.version;
      if (range && next && !semver.satisfies(next, range)) return from;
    }
    return inDownload;
  }

  host.resolveModuleNameLiterals = (literals, from, redirect, _, file) =>
    literals.map((literal) => {
      const name = packageOf(literal.text);
      const mode = ts.getModeForUsageLocation(file, literal, options);
      const start = name ? startingPoint(name, from) : from;
      const found = ts.resolveModuleName(literal.text, start, options, host, cache, redirect, mode);
      if (found.resolvedModule || !name || !swap || !isInside(from, swap.folder)) return found;
      // Peer dependencies aren't downloaded. The project has them.
      return ts.resolveModuleName(literal.text, inProject, options, host, cache, redirect, mode);
    });

  host.resolveTypeReferenceDirectiveReferences = (references, from, redirect, _, file) =>
    references.map((reference) => {
      const text = typeof reference === "string" ? reference : reference.fileName;
      const mode = typeof reference === "string" ? undefined : ts.getModeForFileReference(reference, file?.impliedNodeFormat);
      const name = packageOf(text) ?? text;
      const types = typesPackage(name);
      const start = startingPoint(swap?.names.has(types) ? types : name, from);
      const settings = start === from ? options : { ...options, typeRoots: undefined };
      return ts.resolveTypeReferenceDirective(text, start, settings, host, redirect, directives, mode);
    });

  return ts.createProgram({ rootNames: group.files, options, host });
}

/** The version range the package around a file asks for, if it says. */
function wants(/** @type {string} */ from, /** @type {string} */ name) {
  const [, folder] = slashed(from).match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//) ?? [];
  if (!folder) return undefined;
  let manifest = manifests.get(folder);
  if (!manifest) manifests.set(folder, manifest = readJson(`${folder}/package.json`) ?? {});
  const range = manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name];
  return semver.validRange(range) ?? undefined;
}
/** @type {Map<string, any>} */
const manifests = new Map();
