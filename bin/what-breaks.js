#!/usr/bin/env node
import { main } from "../src/cli.js";
import { Problem } from "../src/problem.js";
import { clean } from "../src/report.js";

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  const expected = error instanceof Problem || code.startsWith("ERR_PARSE_ARGS");
  console.error(expected ? `what-breaks: ${clean(/** @type {Error} */ (error).message)}` : error);
  process.exitCode = 2;
}
