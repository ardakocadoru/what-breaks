import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createWorld, lines, put, TSCONFIG } from "./helpers.js";

const types = { main: "index.js", types: "index.d.ts" };

describe("what it must not report", { concurrency: 4 }, () => {
  /** @type {Awaited<ReturnType<typeof createWorld>>} */
  let world;
  before(async () => { world = await createWorld(); });
  after(() => world.stop());

  it("shares a dependency that both versions accept", async () => {
    // Two copies of a class with a private member don't fit each other.
    const shared = { "index.js": "", "index.d.ts": "export class Shared { private secret: string; }" };
    const user = { "index.js": "", "index.d.ts": 'import { Shared } from "shared";\nexport function use(value: Shared): void;' };
    world.registry.add("shared", "1.0.0", shared, types);
    world.registry.add("shared", "1.1.0", shared, types);
    world.registry.add("user", "2.0.0", user, { ...types, dependencies: { shared: "^1.0.0" } });
    const root = world.project({ user: "1.0.0", shared: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { Shared } from "shared";\nimport { use } from "user";\nuse(new Shared());\n',
      ...put("shared", { version: "1.0.0", ...types }, shared),
      ...put("user", { version: "1.0.0", ...types, dependencies: { shared: "^1.0.0" } }, user),
    });
    const [result] = await world.json(root, "user");
    assert.deepEqual(lines(root, result.breaks), []);
    assert.equal(result.status, "clear");
  });

  it("finds types in a peer dependency the project already has", async () => {
    const plugin = { "index.js": "", "index.d.ts": 'import { Host } from "host";\nexport function plug(host: Host): void;' };
    world.registry.add("plugin", "2.0.0", plugin, { ...types, peerDependencies: { host: "*" } });
    const root = world.project({ plugin: "1.0.0", host: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { Host } from "host";\nimport { plug } from "plugin";\nplug(new Host());\n',
      ...put("host", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export class Host { private a: 1; }" }),
      ...put("plugin", { version: "1.0.0", ...types }, plugin),
    });
    const [result] = await world.json(root, "plugin");
    assert.equal(result.status, "clear");
  });

  it("leaves the old version to libraries that need it", async () => {
    world.registry.add("base", "2.0.0", { "index.js": "", "index.d.ts": "export interface Next { b: 1 }\nexport const other: 1;" }, types);
    const root = world.project({ base: "1.0.0", wrap: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import { other } from "base";\nimport { make } from "wrap";\nexport const a: 1 = make().a;\nexport { other };\n',
      ...put("base", { version: "1.0.0", ...types }, { "index.js": "", "index.d.ts": "export interface Old { a: 1 }\nexport const other: 1;" }),
      ...put("wrap", { version: "1.0.0", ...types, dependencies: { base: "^1.0.0" } }, { "index.js": "", "index.d.ts": 'import { Old } from "base";\nexport function make(): Old;' }),
    });
    const [result] = await world.json(root, "base");
    assert.deepEqual(lines(root, result.breaks), []);
  });

  it("knows a renamed import, a type import and a re-export", async () => {
    const files = { "index.js": "", "index.d.ts": "export interface Shape { a: 1 }\nexport const x: Shape;\nexport default x;" };
    world.registry.add("forms", "2.0.0", files, types);
    const root = world.project({ forms: "1.0.0" }, {
      "tsconfig.json": TSCONFIG,
      "a.ts": 'import type { Shape as S } from "forms";\nimport * as all from "forms";\nexport { x as y } from "forms";\nexport const s: S = all.x;\nexport const later = () => import("forms");\n',
      ...put("forms", { version: "1.0.0", ...types }, files),
    });
    const [result] = await world.json(root, "forms");
    assert.equal(result.status, "clear");
    assert.equal(result.used, 2);
  });
});
