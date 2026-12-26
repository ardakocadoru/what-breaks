import path from "node:path";
import ts from "typescript";
import { packageOf, typesPackage } from "./project.js";

/** @typedef {{file: string, line: number, column: number}} Place */

export function placeOf(/** @type {ts.SourceFile} */ file, /** @type {number} */ start) {
  const { line, character } = file.getLineAndCharacterOfPosition(start);
  return { file: path.normalize(file.fileName), line: line + 1, column: character + 1 };
}

export function visit(/** @type {ts.Node} */ node, /** @type {(node: ts.Node) => void} */ action) {
  action(node);
  ts.forEachChild(node, (child) => visit(child, action));
}

/** Every import or require of a package: the specifier, and where it is. */
export function findImports(/** @type {ts.SourceFile} */ file, /** @type {string} */ name) {
  /** @type {ts.StringLiteralLike[]} */
  const found = [];
  visit(file, (node) => {
    let text;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) text = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) text = node.expression;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) text = node.argument.literal;
    else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const { expression } = node;
      const loads = expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(expression) && expression.text === "require");
      if (loads) text = node.arguments[0];
    }
    if (text && ts.isStringLiteralLike(text) && packageOf(text.text) === name) found.push(text);
  });
  return found;
}

/** Was this name imported from the package, or declared inside it? */
export function isFromPackage(/** @type {ts.TypeChecker} */ checker, /** @type {ts.Symbol | undefined} */ symbol, /** @type {string} */ name) {
  const imported = symbol?.declarations?.some((declaration) => {
    const from = ts.findAncestor(declaration, ts.isImportDeclaration)?.moduleSpecifier;
    return from && ts.isStringLiteral(from) && packageOf(from.text) === name;
  });
  const names = [name, typesPackage(name)];
  return Boolean(imported || follow(checker, symbol)?.declarations?.some((declaration) => {
    const file = declaration.getSourceFile().fileName.replaceAll("\\", "/");
    // The last node_modules counts: packages can be nested, or stored by pnpm.
    const rest = file.slice(file.lastIndexOf("/node_modules/") + "/node_modules/".length);
    return file.includes("/node_modules/") && names.some((name) => rest.startsWith(`${name}/`));
  }));
}

export function follow(/** @type {ts.TypeChecker} */ checker, /** @type {ts.Symbol | undefined} */ symbol) {
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/**
 * Which of a package's exports does the project use, and where?
 * @param {ts.Program} program
 * @param {ts.SourceFile[]} files
 * @param {string} name
 */
export function findUsage(program, files, name) {
  const checker = program.getTypeChecker();
  /** @type {Map<ts.Symbol, Set<string>>} */
  const exported = new Map();
  for (const file of files) {
    for (const literal of findImports(file, name)) {
      const module = checker.getSymbolAtLocation(literal);
      if (!module) continue;
      for (const symbol of checker.getExportsOfModule(module)) {
        const target = follow(checker, symbol);
        if (target) exported.set(target, (exported.get(target) ?? new Set()).add(symbol.name));
      }
    }
  }
  /** @type {Map<string, Place[]>} */
  const used = new Map();
  for (const file of files) {
    visit(file, (node) => {
      if (!ts.isIdentifier(node)) return;
      const symbol = follow(checker, checker.getSymbolAtLocation(node));
      const aliases = symbol && exported.get(symbol);
      if (!aliases) return;
      // One thing can be exported under two names. Use the one in the code.
      const export_ = aliases.has(node.text) ? node.text : [...aliases][0];
      used.set(export_, [...(used.get(export_) ?? []), placeOf(file, node.getStart(file))]);
    });
  }
  return { used, total: exported.size };
}

/**
 * The same question for packages without types, answered from the syntax. We
 * see import { a }, and x.a where x is the whole package.
 * @param {ts.Program} program
 * @param {ts.SourceFile[]} files
 * @param {string} name
 */
export function findUsedNames(program, files, name) {
  const checker = program.getTypeChecker();
  /** @type {{specifier: string, name: string, place: Place}[]} */
  const found = [];
  for (const file of files) {
    /** @type {Map<ts.Symbol, string>} */
    const whole = new Map();
    const add = (/** @type {string} */ specifier, /** @type {ts.Node} */ node, /** @type {string} */ text) =>
      found.push({ specifier, name: text, place: placeOf(file, node.getStart(file)) });
    for (const literal of findImports(file, name)) {
      const specifier = literal.text;
      const { parent } = literal;
      /** @type {(ts.Node | undefined)[]} */
      const wholes = [];
      if (ts.isImportDeclaration(parent)) {
        const bindings = parent.importClause?.namedBindings;
        wholes.push(parent.importClause?.name);
        if (bindings && ts.isNamespaceImport(bindings)) wholes.push(bindings.name);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const one of bindings.elements) add(specifier, one, (one.propertyName ?? one.name).text);
        }
      } else if (ts.isExportDeclaration(parent) && parent.exportClause && ts.isNamedExports(parent.exportClause)) {
        for (const one of parent.exportClause.elements) add(specifier, one, (one.propertyName ?? one.name).text);
      } else if (ts.isCallExpression(parent)) {
        const holder = ts.isAwaitExpression(parent.parent) ? parent.parent : parent;
        const outer = holder.parent;
        if (ts.isPropertyAccessExpression(outer)) add(specifier, outer.name, outer.name.text);
        if (ts.isVariableDeclaration(outer)) {
          if (ts.isIdentifier(outer.name)) wholes.push(outer.name);
          if (ts.isObjectBindingPattern(outer.name)) {
            for (const one of outer.name.elements) {
              const key = one.propertyName ?? one.name;
              if (ts.isIdentifier(key) && !one.dotDotDotToken) add(specifier, one, key.text);
            }
          }
        }
      }
      const byDefault = ts.isImportDeclaration(parent) && parent.importClause?.name;
      if (byDefault) add(specifier, byDefault, "default");
      for (const node of wholes) {
        const symbol = node && checker.getSymbolAtLocation(node);
        if (symbol) whole.set(symbol, specifier);
      }
    }
    visit(file, (node) => {
      if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return;
      const symbol = checker.getSymbolAtLocation(node.expression);
      const specifier = symbol && whole.get(symbol);
      if (specifier) add(specifier, node.name, node.name.text);
    });
  }
  return found;
}

/**
 * The names a JavaScript file exports, or undefined if we can't tell. TypeScript
 * understands module.exports, exports.name and ES modules, without running them.
 */
export function findExportedNames(/** @type {string} */ file) {
  const program = ts.createProgram([file], {
    allowJs: true,
    checkJs: false,
    noLib: true,
    types: [],
    maxNodeModuleJsDepth: 20,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  // getSymbolAtLocation(source) only works for ES modules, so ask the file.
  /** @type {ts.Symbol | undefined} */
  const module = /** @type {any} */ (source)?.symbol;
  if (!source || !module) return undefined;
  const symbols = checker.getExportsOfModule(module);
  const names = new Set(symbols.map((symbol) => symbol.name));
  // Any CommonJS module can be imported as a default.
  if (!ts.isExternalModule(source)) names.add("default");
  const assigned = follow(checker, module.exports?.get(/** @type {ts.__String} */ ("export=")));
  if (assigned) {
    const type = checker.getTypeOfSymbolAtLocation(assigned, source);
    if (type.flags & ts.TypeFlags.Any) return undefined;
    for (const property of checker.getPropertiesOfType(type)) names.add(property.name);
  }
  return names.size ? names : undefined;
}
