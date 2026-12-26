import path from "node:path";

/** @typedef {import("./check.js").Result} Result */
/** @typedef {import("./check.js").Finding} Finding */

const LIMIT = 5;
const STYLES = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 };

/**
 * Text from a package could hold codes that control the terminal, or that
 * change the direction of the text around it.
 */
export const clean = (/** @type {string} */ text) =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");

/** @param {{color: boolean, root: string, width: number}} settings */
export function createReport({ color, root, width }) {
  const paint = (/** @type {keyof typeof STYLES} */ style, /** @type {string} */ text) =>
    color ? `\u001b[${STYLES[style]}m${text}\u001b[0m` : text;
  const count = (/** @type {number} */ number, /** @type {string} */ word) => `${number} ${word}${number === 1 ? "" : "s"}`;
  const shorten = (/** @type {string} */ text) => (text.length > width - 6 ? `${text.slice(0, width - 7)}…` : text);

  function showFindings(/** @type {Finding[]} */ findings, /** @type {string[]} */ out) {
    for (const { title, hint, was, now, places } of findings) {
      out.push("", `  ${paint("bold", shorten(clean(title)))}`);
      if (hint) out.push(`    ${shorten(clean(hint))}`);
      if (was && now) {
        out.push(`    ${paint("red", `- ${shorten(clean(was))}`)}`, `    ${paint("green", `+ ${shorten(clean(now))}`)}`);
      }
      const shown = places.slice(0, LIMIT);
      for (const { file, line, column } of shown) {
        out.push(`    ${paint("cyan", `${clean(path.relative(root, file)).replaceAll("\\", "/")}:${line}:${column}`)}`);
      }
      if (places.length > LIMIT) out.push(`    and ${places.length - LIMIT} more`);
    }
  }

  function full(/** @type {Result} */ result) {
    const { name, from, to, status, breaks, maybe, deprecated, needs, files, used, total, unread } = result;
    const out = ["", `${paint("bold", name)} ${from} → ${to}`, ""];
    const places = breaks.reduce((sum, one) => sum + one.places.length, 0);
    if (status === "unused") out.push("Your code doesn't import it, so there's nothing to compare.");
    if (status === "unknown") out.push(`Couldn't check this one. ${result.reason}`);
    if (status === "breaks") out.push(paint("red", `${count(places, "place")} in your code will break.`));
    if (status === "clear") out.push(paint("green", maybe.length || result.how === "names" ? "Nothing you use was removed." : "Nothing you use was removed or changed shape."));
    showFindings(breaks, out);
    if (maybe.length) {
      out.push("", paint("yellow", "Worth a look, though it may still work:"));
      showFindings(maybe, out);
    }
    if (needs.length) out.push("", paint("yellow", "It also needs:"), ...needs.map((need) => `  ${clean(need)}`));
    if (deprecated.length) {
      out.push("", "Still works, but newly marked as deprecated:");
      showFindings(deprecated, out);
    }
    if (status === "clear" || status === "breaks") {
      const share = total && used ? ` and ${used} of its ${count(total, "export")}` : "";
      out.push("", paint("dim", `Checked ${count(files, "file")}${share}.`),
        paint("dim", "A function that looks the same but behaves differently won't show up here."));
      if (result.how === "names") out.push(paint("dim", "It has no types in one of the versions, so only names were compared."));
    }
    if (unread) out.push(paint("yellow", `${count(unread, "file")} of a kind we can't read yet (such as .vue) also use it.`));
    return out.join("\n");
  }

  function table(/** @type {(Result | {name: string, to: string, error: string})[]} */ results) {
    const out = [""];
    const wide = Math.max(...results.map(({ name }) => name.length));
    const versions = results.map((one) => ("error" in one ? one.to : `${one.from} → ${one.to}`));
    const tall = Math.max(...versions.map((text) => text.length));
    const rank = (/** @type {(typeof results)[number]} */ one) => ("error" in one ? 2 : { breaks: 0, clear: 1, unknown: 2, unused: 3 }[one.status]);
    const order = results.map((one, index) => ({ one, version: versions[index] })).sort((a, b) => rank(a.one) - rank(b.one) || a.one.name.localeCompare(b.one.name));
    for (const { one, version } of order) {
      let says;
      if ("error" in one) says = `couldn't check: ${clean(one.error)}`;
      else if (one.status === "breaks") says = paint("red", `breaks ${count(one.breaks.reduce((sum, { places }) => sum + places.length, 0), "place")}`);
      else if (one.maybe.length) says = paint("yellow", "worth a look");
      else if (one.status === "clear") says = paint("green", "nothing you use changed");
      else if (one.status === "unknown") says = "couldn't tell";
      else says = paint("dim", "not imported by your code");
      if ("needs" in one && one.needs.length) says += paint("yellow", `, needs ${one.needs.map((need) => clean(need).split(/[ .]/)[0] === "A" ? need.split(" ")[2].replace(/\.$/, "") : need.split(" ")[0]).join(", ")}`);
      out.push(`  ${one.name.padEnd(wide)}  ${version.padEnd(tall)}  ${says}`);
    }
    const first = order.find(({ one }) => !("error" in one) && one.status === "breaks");
    if (first) out.push("", `To see the lines, add a name: what-breaks ${first.one.name}`);
    return out.join("\n");
  }

  return { full, table };
}
