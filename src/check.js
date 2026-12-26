import fs from "node:fs";
import path from "node:path";
import semver from "semver";
import ts from "typescript";
import { explain, GONE } from "./explain.js";
import { download, findRelease, isPackageName, remove } from "./npm.js";
import { Problem } from "./problem.js";
import { compile, createReader } from "./programs.js";
import { installed, packageFolder, readJson, typesPackage } from "./project.js";
import { findExportedNames, findImports, findUsage, findUsedNames, follow, placeOf } from "./usage.js";

/**
 * @typedef {import("./usage.js").Place} Place
 * @typedef {{title: string, hint?: string, was?: string, now?: string, code?: number, places: Place[]}} Finding
 * @typedef {{
 *   name: string, from: string, to: string,
 *   status: "breaks" | "clear" | "unused" | "unknown",
 *   how?: "types" | "names", reason?: string,
 *   breaks: Finding[], maybe: Finding[], deprecated: Finding[], needs: string[],
 *   files: number, used?: number, total?: number, unread: number,
 * }} Result
 */

/** @param {ReturnType<typeof import("./project.js").openProject>} project */
export function createChecker(project) {
  const reader = createReader();
  /** @type {Map<import("./project.js").Group, {program: ts.Program, errors: Set<string>}>} */
  const today = new Map();

  /** The project as it is now. Its existing errors aren't the upgrade's fault. */
  function compileToday(/** @type {import("./project.js").Group} */ group) {
    let known = today.get(group);
    if (!known) {
      known = withErrors(group, compile(project.root, group, reader));
      today.set(group, known);
    }
    return known;
  }

  /** @returns {Promise<Result>} */
  async function check(/** @type {string} */ name, /** @type {string} */ wanted) {
    if (!isPackageName(name)) throw new Problem(`"${name}" isn't a package name.`);
    const current = installed(project.root, name);
    if (!current) throw new Problem(`${name} isn't installed here. Run npm install first, so there's something to compare with.`);
    if (!semver.valid(current.version)) throw new Problem(`The installed ${name} has a version that can't be read: ${current.version}`);
    const next = await findRelease(name, wanted, project.root);
    const to = next.version;
    /** @type {Result} */
    const result = {
      name, from: current.version, to, status: "unused",
      breaks: [], maybe: [], deprecated: [], files: 0, unread: 0,
      needs: findNeeds(project.root, name, current.version, next),
    };
    // Code imports "react", never "@types/react".
    const imported = name.startsWith("@types/") ? name.slice(7).replace("__", "/") : name;
    const mentions = new RegExp(`["'\`]${imported.replace(/[.\\]/g, "\\$&")}(?:/[^"'\`]*)?["'\`]`);
    const isMentioned = (/** @type {string} */ file) => mentions.test(fs.readFileSync(file, "utf8"));
    const importing = new Set(project.files.filter(isMentioned));
    // JSX uses its library without an import, usually React.
    const jsx = project.groups.filter(({ options }) => (options.jsxImportSource ?? "react") === imported)
      .flatMap(({ files }) => files.filter((file) => /\.[jt]sx$/.test(file)));
    for (const file of jsx) importing.add(file);
    result.files = name === imported ? importing.size : project.files.length;
    result.unread = project.templates.filter(isMentioned).length;
    if (!importing.size && !name.startsWith("@types/")) return result;

    /** @type {string[]} */
    const folders = [];
    const fetch = async (/** @type {string[]} */ ...packages) => {
      const folder = await download(packages, project.root);
      folders.push(folder);
      return folder;
    };
    try {
      let folder = await fetch(`${name}@${to}`);
      const names = name === imported ? [name, typesPackage(name)] : [name];
      const specifiers = findSpecifiers(importing, imported);
      if (!specifiers.size) specifiers.add(imported);
      // Many packages keep their types apart, in DefinitelyTyped. Get the ones
      // for each version, even if the project never installed them.
      let earlier;
      let [oldTyped, newTyped] = [project.root, folder].map((start) => isTyped(resolveAll(specifiers, start)));
      if (name === imported && !(oldTyped && newTyped)) {
        const [oldTypes, newTypes] = await Promise.all([current.version, to].map((version, index) =>
          ([oldTyped, newTyped][index] ? undefined : findTypes(name, version, project.root))));
        if ((oldTyped || oldTypes) && (newTyped || newTypes)) {
          if (oldTypes) earlier = await fetch(oldTypes.spec);
          if (newTypes) folder = await fetch(`${name}@${to}`, newTypes.spec);
          oldTyped ||= isTyped(resolveAll(specifiers, earlier ?? project.root));
          newTyped ||= isTyped(resolveAll(specifiers, folder));
        }
        // The same types for both versions would show no difference at all.
        const before = oldTypes?.version ?? installed(project.root, typesPackage(name))?.version;
        if (newTypes && !newTypes.exact && newTypes.version === before) newTyped = false;
      }
      result.how = name !== imported || (oldTyped && newTyped) ? "types" : "names";
      if (result.how === "types") compareTypes(result, importing, names, imported, folder, earlier);
      else compareNames(result, importing, imported, folder);
      addMissingPaths(result, importing, imported, folder);
      addRequireOnly(result, importing, imported, folder);
    } finally {
      for (const folder of folders) {
        reader.forget(folder);
        remove(folder);
      }
    }
    if (result.breaks.length) result.status = "breaks";
    else if (result.status !== "unknown") result.status = "clear";
    return result;
  }

  function findSpecifiers(/** @type {Set<string>} */ importing, /** @type {string} */ name) {
    const found = new Set();
    for (const file of sources(importing)) for (const { text } of findImports(file, name)) found.add(text);
    return /** @type {Set<string>} */ (found);
  }

  function sources(/** @type {Set<string>} */ names) {
    return project.groups.flatMap((group) => {
      const { program } = compileToday(group);
      return group.files.filter((file) => names.has(file)).map((file) => program.getSourceFile(file)).filter((file) => file !== undefined);
    });
  }

  /**
   * @param {Result} result
   * @param {Set<string>} importing
   * @param {string[]} names
   * @param {string} imported
   * @param {string} folder
   * @param {string} [earlier] where the old version's types are, if not here
   */
  function compareTypes(result, importing, names, imported, folder, earlier) {
    const used = new Set();
    for (const group of project.groups) {
      const { program: before, errors } = earlier
        ? withErrors(group, compile(project.root, group, reader, { names: new Set(names), folder: earlier }))
        : compileToday(group);
      const after = compile(project.root, group, reader, { names: new Set(names), folder });
      const [old, new_] = [before.getTypeChecker(), after.getTypeChecker()];
      for (const file of group.files) {
        const fresh = listErrors(after, file).filter(({ key }) => !errors.has(key));
        // "x implicitly has an any type" is what's left behind by a real error.
        const causes = fresh.filter(({ error }) => !IMPLIED.has(error.code));
        for (const { error, source } of causes.length ? causes : fresh) {
          const { title, hint, was, now } = explain(error, source, old, new_, imported);
          // JavaScript doesn't check types, so there only missing things matter.
          const sure = group.strict || GONE.has(error.code);
          add(sure ? result.breaks : result.maybe, { title, hint, was, now, code: error.code }, placeOf(source, error.start ?? 0));
        }
      }
      const files = group.files.filter((file) => importing.has(file)).map((file) => before.getSourceFile(file)).filter((file) => file !== undefined);
      const usage = findUsage(before, files, imported);
      for (const one of usage.used.keys()) used.add(one);
      result.total = Math.max(result.total ?? 0, usage.total);
      findDeprecated(result, files, imported, old, new_, usage.used);
    }
    result.used = used.size;
  }

  /**
   * @param {Result} result
   * @param {ts.SourceFile[]} files
   * @param {string} name
   * @param {ts.TypeChecker} old
   * @param {ts.TypeChecker} new_
   * @param {Map<string, Place[]>} used
   */
  function findDeprecated(result, files, name, old, new_, used) {
    const list = (/** @type {ts.TypeChecker} */ checker) => {
      const found = new Map();
      for (const literal of files.flatMap((file) => findImports(file, name))) {
        const module = checker.getSymbolAtLocation(literal);
        for (const symbol of module ? checker.getExportsOfModule(module) : []) {
          const tags = follow(checker, symbol)?.getJsDocTags(checker) ?? [];
          const tag = tags.find((tag) => tag.name === "deprecated");
          if (tag) found.set(symbol.name, ts.displayPartsToString(tag.text).replace(/\s+/g, " ").trim());
        }
      }
      return found;
    };
    const already = list(old);
    for (const [export_, advice] of list(new_)) {
      if (already.has(export_) || !used.has(export_)) continue;
      for (const place of used.get(export_) ?? []) add(result.deprecated, { title: export_, hint: advice || undefined }, place);
    }
  }

  /**
   * @param {Result} result
   * @param {Set<string>} importing
   * @param {string} name
   * @param {string} folder
   */
  function compareNames(result, importing, name, folder) {
    /** @type {Map<string, Set<string> | undefined>[]} */
    const [old, new_] = [project.root, folder].map((start) => {
      const files = resolveAll(findSpecifiers(importing, name), start, true);
      return new Map([...files].map(([specifier, file]) => [specifier, file ? findExportedNames(file) : undefined]));
    });
    let looked = 0;
    let hasDefault = false;
    const used = new Set();
    for (const group of project.groups) {
      const { program } = compileToday(group);
      const files = group.files.filter((file) => importing.has(file)).map((file) => program.getSourceFile(file)).filter((file) => file !== undefined);
      for (const { specifier, name: one, place } of findUsedNames(program, files, name)) {
        const [had, has] = [old.get(specifier), new_.get(specifier)];
        if (!had?.has(one) || !has) continue;
        if (one === "default") {
          // That it still exists says nothing about what's in it.
          hasDefault = true;
          if (!has.has(one)) add(result.breaks, { title: "There's no default export any more" }, place);
          continue;
        }
        looked += 1;
        used.add(one);
        if (!has.has(one)) add(result.breaks, { title: `${one} was removed` }, place);
      }
    }
    result.used = used.size;
    if (!looked && !result.breaks.length) {
      result.status = "unknown";
      result.reason = result.used === 0 && hasDefault
        ? "It has no types. Its default export is still there, but it may have changed."
        : "It has no types, and its exports can't be read without running it.";
    }
  }

  /**
   * Deep imports such as "pkg/lib/thing" can disappear when a package adds an
   * "exports" list. Older TypeScript settings don't notice, but Node does.
   * @param {Result} result
   * @param {Set<string>} importing
   * @param {string} name
   * @param {string} folder
   */
  function addMissingPaths(result, importing, name, folder) {
    if (result.name.startsWith("@types/")) return;
    const known = new Set(result.breaks.flatMap(({ places }) => places.map((place) => `${place.file}:${place.line}`)));
    const [old, new_] = [project.root, folder].map((start) => resolveAll(findSpecifiers(importing, name), start, true));
    for (const file of sources(importing)) {
      for (const literal of findImports(file, name)) {
        const place = placeOf(file, literal.getStart(file));
        if (!old.get(literal.text) || new_.get(literal.text) || known.has(`${place.file}:${place.line}`)) continue;
        add(result.breaks, { title: `"${literal.text}" can't be found any more` }, place);
      }
    }
  }

  /**
   * A package can stop supporting require(). Newer Node versions allow it
   * anyway, but then the default export moves to .default.
   * @param {Result} result
   * @param {Set<string>} importing
   * @param {string} name
   * @param {string} folder
   */
  function addRequireOnly(result, importing, name, folder) {
    if (result.name.startsWith("@types/")) return;
    for (const file of sources(importing)) {
      for (const literal of findImports(file, name)) {
        const call = literal.parent;
        if (!ts.isCallExpression(call) || call.expression.kind === ts.SyntaxKind.ImportKeyword) continue;
        if (isModule(literal.text, project.root) !== false || isModule(literal.text, folder) !== true) continue;
        const takesNames = ts.isPropertyAccessExpression(call.parent)
          || (ts.isVariableDeclaration(call.parent) && ts.isObjectBindingPattern(call.parent.name));
        const works = takesNames && "require_module" in process.features;
        add(works ? result.maybe : result.breaks, {
          title: `${literal.text} no longer supports require()`,
          hint: works ? "Your Node version allows it anyway. Before 20.19 it's an error."
            : "Use import. Newer Node versions allow require(), but put the default export under .default.",
        }, placeOf(file, literal.getStart(file)));
      }
    }
  }

  return check;
}

/** Does require() of this lead to an ES module? Undefined if to nothing. */
function isModule(/** @type {string} */ specifier, /** @type {string} */ start) {
  const options = { allowJs: true, noDtsResolution: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const { resolvedModule } = ts.resolveModuleName(specifier, path.join(start, "_.cts"), options, ts.sys, undefined, undefined, ts.ModuleKind.CommonJS);
  if (!resolvedModule) return undefined;
  return ts.getImpliedNodeFormatForFile(resolvedModule.resolvedFileName, undefined, ts.sys, options) === ts.ModuleKind.ESNext;
}

const IMPLIED = new Set([7005, 7006, 7019, 7031, 7034]);

function withErrors(/** @type {import("./project.js").Group} */ group, /** @type {ts.Program} */ program) {
  return { program, errors: new Set(group.files.flatMap((name) => listErrors(program, name).map(({ key }) => key))) };
}

function listErrors(/** @type {ts.Program} */ program, /** @type {string} */ name) {
  const source = program.getSourceFile(name);
  if (!source) return [];
  return program.getSemanticDiagnostics(source).filter(({ category }) => category === ts.DiagnosticCategory.Error)
    .map((error) => ({ key: `${name}|${error.start}|${error.code}`, error, source }));
}

function add(/** @type {Finding[]} */ list, /** @type {Omit<Finding, "places">} */ finding, /** @type {Place} */ place) {
  const same = list.find((one) => one.title === finding.title && one.was === finding.was && one.now === finding.now && one.hint === finding.hint);
  if (same) same.places.push(place);
  else list.push({ ...finding, places: [place] });
}

/** Find the file each import leads to, starting from a project or a download. */
function resolveAll(/** @type {Set<string>} */ specifiers, /** @type {string} */ start, script = false) {
  const options = {
    allowJs: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    customConditions: ["node"],
    ...(script ? { noDtsResolution: true } : {}),
  };
  return new Map([...specifiers].map((specifier) => {
    const { resolvedModule } = ts.resolveModuleName(specifier, path.join(start, "_.ts"), options, ts.sys);
    return [specifier, resolvedModule?.resolvedFileName];
  }));
}

/** Imports that lead nowhere don't count. Those are reported on their own. */
function isTyped(/** @type {Map<string, string | undefined>} */ files) {
  const found = [...files.values()].filter((file) => file !== undefined);
  return found.length > 0 && found.every((file) => /\.[mc]?tsx?$/.test(file));
}

/** The DefinitelyTyped version that describes this version of the package. */
async function findTypes(/** @type {string} */ name, /** @type {string} */ version, /** @type {string} */ root) {
  const { major, minor } = /** @type {semver.SemVer} */ (semver.parse(version));
  for (const [range, exact] of /** @type {const} */ ([[`${major}.${minor}`, true], [`${major}`, false]])) {
    try {
      const { version: found } = await findRelease(typesPackage(name), range, root);
      return { spec: `${typesPackage(name)}@${found}`, version: found, exact };
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
    }
  }
  return undefined;
}

/** What has to change around the package before it can be installed at all. */
function findNeeds(/** @type {string} */ root, /** @type {string} */ name, /** @type {string} */ from, /** @type {any} */ next) {
  const fits = (/** @type {string} */ version, /** @type {string} */ range) =>
    !semver.validRange(range) || semver.satisfies(version, range, { includePrerelease: true });
  const needs = [];
  const node = next.engines?.node;
  if (node && !fits(process.version, node)) needs.push(`Node ${node}. You have ${process.version.slice(1)}.`);
  for (const [peer, range] of Object.entries(next.peerDependencies ?? {})) {
    if (next.peerDependenciesMeta?.[peer]?.optional) continue;
    const have = installed(root, peer)?.version;
    if (!have) needs.push(`${peer} ${range}. It isn't installed.`);
    else if (!fits(have, range)) needs.push(`${peer} ${range}. You have ${have}.`);
  }
  // Other packages here may only accept the old version.
  const shelf = packageFolder(root, name)?.slice(0, -name.length);
  for (const other of shelf ? listPackages(shelf) : []) {
    const manifest = readJson(path.join(shelf ?? "", other, "package.json"));
    const range = manifest?.peerDependencies?.[name];
    if (range && fits(from, range) && !fits(next.version, range)) {
      needs.push(`A newer ${other}. Version ${manifest.version} only accepts ${name} ${range}.`);
    }
  }
  return needs;
}

function listPackages(/** @type {string} */ shelf) {
  return fs.readdirSync(shelf).filter((name) => !name.startsWith(".")).flatMap((name) =>
    name.startsWith("@") ? fs.readdirSync(path.join(shelf, name)).map((inner) => `${name}/${inner}`) : [name]);
}
