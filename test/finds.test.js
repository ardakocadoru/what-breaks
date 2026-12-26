import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createWorld, lines, put, TSCONFIG } from "./helpers.js";

const types = { main: "index.js", types: "index.d.ts" };

describe("what it finds", { concurrency: 4 }, () => {
  /** @type {Awaited<ReturnType<typeof createWorld>>} */
  let world;
  before(async () => { world = await createWorld(); });
  after(() => world.stop());

  it("finds removed exports, and ignores errors that were already there", async () => {
    world.registry.add("tools", "2.0.0", { "index.js": "", "index.d.ts": "export function kept(): void;" }, types);
    const root = world.project({ tools: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "src/a.ts": 'import { gone, kept } from "tools";\nconst old: number = "wrong already";\ngone();\nkept();\n',
      "src/b.ts": 'export const other: number = "also wrong";\n',
      ...put("tools", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export function kept(): void;\nexport function gone(): void;\nexport function unused(): void;" }),
    });
    const [result] = await world.json(root, "tools");
    assert.equal(result.status, "breaks");
    assert.deepEqual(lines(root, result.breaks), ["gone was removed @ src/a.ts:1"]);
    assert.deepEqual([result.used, result.total], [2, 3]);
  });

  it("says nothing breaks when only unused things were removed", async () => {
    world.registry.add("quiet", "2.0.0", { "index.js": "", "index.d.ts": "export function kept(): void;" }, types);
    const root = world.project({ quiet: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { kept } from "quiet";\nkept();\n',
      ...put("quiet", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export function kept(): void;\nexport function gone(): void;" }),
    });
    const { code, out } = await world.run(root, "quiet");
    assert.equal(code, 0);
    assert.match(out, /Nothing you use was removed or changed shape\./);
  });

  it("shows a function's arguments before and after", async () => {
    world.registry.add("args", "2.0.0", { "index.js": "", "index.d.ts": "export function run(name: string, times: number): void;" }, types);
    const root = world.project({ args: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { run } from "args";\nrun("x");\n',
      ...put("args", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export function run(name: string): void;" }),
    });
    const [{ breaks }] = await world.json(root, "args");
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0].title, "run() takes different arguments");
    assert.equal(breaks[0].was, "run(name: string): void");
    assert.equal(breaks[0].now, "run(name: string, times: number): void");
  });

  it("finds import paths that a new exports list hides", async () => {
    const files = { "index.js": "exports.a = 1;", "index.d.ts": "export const a: number;", "lib/deep.js": "exports.b = 1;", "lib/deep.d.ts": "export const b: number;" };
    world.registry.add("paths", "2.0.0", files, { ...types, exports: { ".": "./index.js" } });
    const root = world.project({ paths: "1.0.0" }, {
      "a.js": 'const { a } = require("paths");\nconst { b } = require("paths/lib/deep");\n',
      ...put("paths", { version: "1.0.0", ...types }, files),
    });
    const [{ breaks }] = await world.json(root, "paths");
    assert.deepEqual(lines(root, breaks), ['"paths/lib/deep" can\'t be found any more @ a.js:2']);
  });

  it("separates what's missing from what only has a new type, in JavaScript", async () => {
    world.registry.add("loose", "2.0.0", { "index.js": "", "index.d.ts": "export function size(value: number): void;\nexport const box: {};" }, types);
    const root = world.project({ loose: "1.0.0" }, {
      "a.js": 'const { size, box } = require("loose");\nsize("text");\nbox.open();\n',
      ...put("loose", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export function size(value: string): void;\nexport const box: { open(): void };" }),
    });
    const [{ breaks, maybe }] = await world.json(root, "loose");
    assert.deepEqual(lines(root, breaks), ["box.open is gone @ a.js:3"]);
    assert.deepEqual(lines(root, maybe), ["size doesn't fit your code any more @ a.js:2"]);
  });

  it("compares names when a package has no types", async () => {
    world.registry.add("plain", "2.0.0", { "index.js": "exports.kept = () => 1;" });
    const root = world.project({ plain: "1.0.0" }, {
      "a.js": 'const plain = require("plain");\nplain.kept();\nplain.gone();\n',
      "b.mjs": 'import { gone } from "plain";\ngone();\n',
      ...put("plain", { version: "1.0.0" }, { "index.js": "exports.kept = () => 1;\nexports.gone = () => 2;" }),
    });
    const [result] = await world.json(root, "plain");
    assert.equal(result.how, "names");
    assert.deepEqual(lines(root, result.breaks), ["gone was removed @ a.js:3", "gone was removed @ b.mjs:1"]);
  });

  it("admits it when it can't tell", async () => {
    const files = { "index.js": "module.exports = Function('return {}')();" };
    world.registry.add("opaque", "2.0.0", files);
    const root = world.project({ opaque: "1.0.0" }, {
      "a.js": 'const opaque = require("opaque");\nopaque.run();\n',
      ...put("opaque", { version: "1.0.0" }, files),
    });
    const { code, out } = await world.run(root, "opaque");
    assert.equal(code, 2);
    assert.match(out, /Couldn't check this one/);
  });

  it("uses DefinitelyTyped for the right version", async () => {
    world.registry.add("apart", "2.0.0", { "index.js": "" });
    world.registry.add("@types/apart", "1.0.0", { "index.d.ts": "export function a(): void;\nexport function b(): void;" }, { types: "index.d.ts" });
    world.registry.add("@types/apart", "2.0.0", { "index.d.ts": "export function a(): void;" }, { types: "index.d.ts" });
    const root = world.project({ apart: "1.0.0" }, {
      "a.js": 'const { a, b } = require("apart");\na();\nb();\n',
      ...put("apart", { version: "1.0.0" }, { "index.js": "" }),
    });
    const [result] = await world.json(root, "apart");
    assert.equal(result.how, "types");
    assert.equal(result.breaks.length, 1);
    assert.match(result.breaks[0].title, /^b/);
  });

  it("notices when require() stops working", async () => {
    const files = { "index.js": "export default function run() {}\nexport const a = 1;", "index.d.ts": "export default function run(): void;\nexport const a: number;" };
    world.registry.add("modern", "2.0.0", files, { ...types, type: "module" });
    const root = world.project({ modern: "1.0.0" }, {
      "a.js": 'const modern = require("modern");\nmodern.a;\n',
      ...put("modern", { version: "1.0.0", ...types }, { "index.js": "exports.a = 1;", "index.d.ts": files["index.d.ts"] }),
    });
    const [{ breaks }] = await world.json(root, "modern");
    assert.deepEqual(lines(root, breaks), ["modern no longer supports require() @ a.js:1"]);
  });

  it("lists what else has to change, and new deprecations", async () => {
    world.registry.add("core", "2.0.0", { "index.js": "", "index.d.ts": "/** @deprecated Use b. */\nexport function a(): void;" }, { ...types, engines: { node: ">=999" }, peerDependencies: { host: "^3.0.0" } });
    const root = world.project({ core: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { a } from "core";\na();\n',
      ...put("core", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export function a(): void;" }),
      ...put("host", { version: "2.0.0" }, {}),
      ...put("plugin", { version: "1.5.0", peerDependencies: { core: "^1.0.0" } }, {}),
    });
    const [{ needs, deprecated, status }] = await world.json(root, "core");
    assert.equal(status, "clear");
    assert.deepEqual(needs, [
      `Node >=999. You have ${process.versions.node}.`,
      "host ^3.0.0. You have 2.0.0.",
      "A newer plugin. Version 1.5.0 only accepts core ^1.0.0.",
    ]);
    assert.equal(deprecated[0].title, "a");
    assert.equal(deprecated[0].hint, "Use b.");
  });

  it("follows project references, and counts files it can't read", async () => {
    world.registry.add("split", "2.0.0", { "index.js": "", "index.d.ts": "export const a: 1;" }, types);
    const options = JSON.parse(TSCONFIG).compilerOptions;
    const root = world.project({ split: "1.0.0" }, {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }] }),
      "tsconfig.app.json": JSON.stringify({ compilerOptions: { ...options, paths: { "@/*": ["./src/*"] } }, include: ["src"] }),
      "tsconfig.node.json": JSON.stringify({ compilerOptions: options, files: ["config.ts"] }),
      "src/a.ts": 'export { b } from "split";\n',
      "src/b.ts": 'import { b } from "@/a";\nexport const c = b;\n',
      "config.ts": 'import { b } from "split";\nexport default b;\n',
      "src/App.vue": '<script>\nimport { b } from "split";\n</script>\n',
      ...put("split", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export const a: 1;\nexport const b: 1;" }),
    });
    const [result] = await world.json(root, "split");
    assert.deepEqual(lines(root, result.breaks), ["b was removed @ config.ts:1", "b was removed @ src/a.ts:1"]);
    assert.equal(result.unread, 1);
  });

  it("checks everything outdated at once", async () => {
    const old = { "index.js": "", "index.d.ts": "export const a: 1;\nexport const b: 1;" };
    for (const name of ["one", "two", "three"]) {
      world.registry.add(name, "1.0.0", old, types);
      world.registry.add(name, "2.0.0", { "index.js": "", "index.d.ts": "export const a: 1;" }, types);
    }
    const root = world.project({ one: "1.0.0", two: "1.0.0", three: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { b } from "one";\nimport { a } from "two";\nexport { a, b };\n',
      ...put("one", { version: "1.0.0", ...types }, old),
      ...put("two", { version: "1.0.0", ...types }, old),
      ...put("three", { version: "1.0.0", ...types }, old),
    });
    const { code, out } = await world.run(root);
    assert.equal(code, 1);
    assert.match(out, /one +1\.0\.0 → 2\.0\.0 +breaks 1 place\n +two +1\.0\.0 → 2\.0\.0 +nothing you use changed\n +three +1\.0\.0 → 2\.0\.0 +not imported/);
  });
});
