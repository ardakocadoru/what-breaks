import { parseArgs } from "node:util";
import { createChecker } from "./check.js";
import { findOutdated } from "./npm.js";
import { Problem } from "./problem.js";
import { openProject } from "./project.js";
import { createReport } from "./report.js";

const HELP = `See which lines of your code break before you upgrade a package.

  what-breaks              check everything that's outdated
  what-breaks zod          check the latest zod
  what-breaks zod@4.1.0    check one version

  --json    print the result as JSON
  --help    show this

Nothing in your project is changed, and no package code is run.
Exits with 1 if something breaks, and 2 if it couldn't check.`;

const AT_ONCE = 4;

/** @param {string[]} words @returns {Promise<number>} the exit code */
export async function main(words) {
  const { values, positionals } = parseArgs({
    args: words,
    allowPositionals: true,
    options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const project = openProject(process.cwd());
  const color = !process.env.NO_COLOR && Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);
  const width = Math.max(60, process.stdout.columns || Number(process.env.COLUMNS) || 150);
  const report = createReport({ color, root: project.root, width });
  const check = createChecker(project);
  const wait = (/** @type {string} */ text) => {
    if (process.stderr.isTTY) process.stderr.write(`\r\u001b[K${text}`);
  };

  if (positionals.length) {
    const results = [];
    for (const word of positionals) {
      const at = word.indexOf("@", 1);
      const [name, version] = at < 0 ? [word, "latest"] : [word.slice(0, at), word.slice(at + 1)];
      wait(`Checking ${name}`);
      results.push(await check(name, version || "latest"));
      wait("");
    }
    console.log(values.json ? JSON.stringify(results, null, 2) : results.map(report.full).join("\n"));
    return results.some(({ status }) => status === "breaks") ? 1 : results.some(({ status }) => status === "unknown") ? 2 : 0;
  }

  wait("Looking for outdated packages");
  const outdated = await findOutdated(project.root);
  if (!outdated.length) {
    wait("");
    console.log(values.json ? "[]" : "Everything is up to date.");
    return 0;
  }
  /** @type {Parameters<typeof report.table>[0]} */
  const results = [];
  const queue = [...outdated];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let one = queue.shift(); one; one = queue.shift()) {
      wait(`Checking ${one.name} (${results.length} of ${outdated.length} done)`);
      try {
        results.push(await check(one.name, one.latest));
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        results.push({ name: one.name, to: one.latest, error: error.message });
      }
    }
  }));
  wait("");
  console.log(values.json ? JSON.stringify(results, null, 2) : report.table(results));
  const unsure = results.some((one) => "error" in one || one.status === "unknown");
  return results.some((one) => "status" in one && one.status === "breaks") ? 1 : unsure ? 2 : 0;
}
