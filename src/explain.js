import ts from "typescript";
import { follow, isFromPackage } from "./usage.js";

/** Errors that mean something is missing, not only that its type changed. */
export const GONE = new Set([
  1192, 2305, 2307, 2339, 2349, 2351, 2551, 2554, 2555, 2613, 2614, 2694, 2724,
]);

const FORMAT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
  | ts.TypeFormatFlags.WriteArrowStyleSignature;

function nodeAt(/** @type {ts.SourceFile} */ file, /** @type {number} */ position) {
  /** @type {ts.Node} */
  let node = file;
  for (;;) {
    const inner = ts.forEachChild(node, (child) =>
      child.getStart(file) <= position && position < child.end ? child : undefined);
    if (!inner) return node;
    node = inner;
  }
}

/** The part of the package an error is about: usually a call around it. */
function findSubject(/** @type {ts.Node} */ node, /** @type {ts.TypeChecker} */ checker, /** @type {string} */ name) {
  for (let at = node; at && !ts.isSourceFile(at) && !ts.isStatement(at); at = at.parent) {
    let target;
    if (ts.isIdentifier(at)) target = at;
    else if (ts.isCallExpression(at) || ts.isNewExpression(at)) target = at.expression;
    else if (ts.isJsxOpeningLikeElement(at)) target = at.tagName;
    if (target && ts.isPropertyAccessExpression(target)) target = target.name;
    if (target && isFromPackage(checker, checker.getSymbolAtLocation(target), name)) return target;
  }
  return undefined;
}

function show(/** @type {ts.TypeChecker} */ checker, /** @type {ts.Node} */ node) {
  const call = [node.parent, node.parent?.parent].find((one) => one && (ts.isCallExpression(one) || ts.isNewExpression(one))
    && (one.expression === node || one.expression === node.parent));
  const name = node.getText();
  if (call) {
    const signature = checker.getResolvedSignature(/** @type {ts.CallLikeExpression} */ (call));
    // The declaration reads better than the version filled in for this call.
    const declared = signature?.declaration;
    const plain = declared && !ts.isJSDocSignature(declared) && checker.getSignatureFromDeclaration(declared);
    const shown = plain || signature;
    if (shown) {
      const text = checker.signatureToString(shown, undefined, FORMAT);
      return `${name}${text.replace(/\) => /, "): ")}`.replace(/\s+/g, " ");
    }
  }
  const symbol = follow(checker, checker.getSymbolAtLocation(node));
  if (!symbol) return undefined;
  const type = checker.typeToString(checker.getTypeOfSymbolAtLocation(symbol, node), undefined, FORMAT);
  // "typeof Route" says nothing about what changed.
  return type.startsWith("typeof ") || type === "any" ? undefined : `${name}: ${type}`.replace(/\s+/g, " ");
}

/**
 * Say what an error means for the person upgrading.
 * @param {ts.Diagnostic} error
 * @param {ts.SourceFile} file
 * @param {ts.TypeChecker} before
 * @param {ts.TypeChecker} after
 * @param {string} name
 */
export function explain(error, file, before, after, name) {
  const start = error.start ?? 0;
  const node = nodeAt(file, start);
  const text = node.getText(file);
  const message = ts.flattenDiagnosticMessageText(error.messageText, "\n");
  const similar = message.match(/Did you mean (?:to use )?'([^']+)'/)?.[1];
  const hint = similar && !similar.includes("import") ? `A similar name still exists: ${similar}` : undefined;
  switch (error.code) {
    case 2305: case 2614: case 2694: case 2724:
      return { title: `${text} was removed`, hint };
    case 1192: case 2613:
      return { title: "There's no default export any more", hint: undefined };
    case 2307:
      return { title: `${text} can't be found any more`, hint: undefined };
    case 2339: case 2551: {
      const owner = ts.isPropertyAccessExpression(node.parent) ? node.parent.expression.getText(file) : "";
      const short = owner.length < 40 && !owner.includes("\n") ? owner : "…";
      return { title: owner ? `${short}.${text} is gone` : `${text} is gone`, hint };
    }
  }
  const subject = findSubject(node, before, name);
  const was = subject && show(before, subject);
  const now = subject && show(after, subject);
  const known = was && now && was !== now ? { was, now } : {};
  if (subject && (error.code === 2554 || error.code === 2555)) {
    return { title: `${subject.getText(file)}() takes different arguments`, hint: undefined, ...known };
  }
  // The last line of a long type error is the most specific one.
  const reason = message.split("\n").at(-1)?.trim().replace(/\.$/, "") ?? message;
  const title = subject ? `${subject.getText(file)} doesn't fit your code any more` : reason;
  return { title, hint: subject ? reason : undefined, ...known };
}
