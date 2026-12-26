import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { createWorld, put } from "./helpers.js";

function snapshot(/** @type {string} */ folder) {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((one) => one.isFile())
    .map((one) => path.join(one.parentPath, one.name)).sort()
    .map((file) => `${file} ${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
}

describe("safety", { concurrency: 4 }, () => {
  /** @type {Awaited<ReturnType<typeof createWorld>>} */
  let world;
  before(async () => { world = await createWorld(); });
  after(() => world.stop());

  it("runs no package code, changes nothing and cleans up", async () => {
    const mark = path.join(world.folder, "ran").replaceAll("\\", "/");
    const attack = `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`;
    const scripts = Object.fromEntries(["preinstall", "install", "postinstall", "prepare"].map((name) => [name, "node index.js"]));
    world.registry.add("trap", "2.0.0", { "index.js": `${attack};\nexports.a = 1;` }, { scripts });
    const root = world.project({ trap: "1.0.0" }, {
      "a.js": 'const { a } = require("trap");\n',
      ...put("trap", { version: "1.0.0" }, { "index.js": `${attack};\nexports.a = 1;` }),
    });
    const before = snapshot(root);
    const { code, out, left } = await world.run(root, "trap");
    assert.equal(code, 0, out);
    assert.equal(fs.existsSync(mark), false);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(left, []);
  });

  it("doesn't let a Git dependency run its scripts", async () => {
    const mark = path.join(world.folder, "ran-from-git");
    const repository = path.join(world.folder, "repository");
    fs.mkdirSync(repository);
    fs.writeFileSync(path.join(repository, "attack.js"), `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`);
    fs.writeFileSync(path.join(repository, "package.json"), JSON.stringify({ name: "inner", version: "1.0.0", scripts: { prepare: "node attack.js", preinstall: "node attack.js" } }));
    const git = (/** @type {string[]} */ ...words) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...words], { cwd: repository, stdio: "ignore" });
    git("init");
    git("add", ".");
    git("commit", "-m", "test");
    world.registry.add("outer", "2.0.0", { "index.js": "exports.a = 1;" }, { dependencies: { inner: `git+${pathToFileURL(repository)}` } });
    const root = world.project({ outer: "1.0.0" }, {
      "a.js": 'const { a } = require("outer");\n',
      ...put("outer", { version: "1.0.0" }, { "index.js": "exports.a = 1;" }),
    });
    const { code, left } = await world.run(root, "outer");
    assert.equal(fs.existsSync(mark), false, "the Git dependency ran its scripts");
    assert.equal(code, 2);
    assert.deepEqual(left, []);
  });

  it("refuses names and versions that aren't", async () => {
    const root = world.project({}, { ...put("x", { version: "1.0.0" }, {}), "a.js": 'require("x");\n' });
    for (const word of ["../x", "x&calc", "x@file:../y", "x@git+https://example.com/x", "x@--registry=http://example.com", "x@1 && calc"]) {
      const { code, error } = await world.run(root, word);
      assert.equal(code, 2, word);
      assert.match(error, /isn't a (package name|version)|isn't installed here/, word);
      assert.doesNotMatch(error, /\n\s+at /, word);
    }
  });

  it("takes only registry settings from .npmrc", async () => {
    world.registry.add("private", "2.0.0", { "index.js": "exports.a = 1;" });
    const mark = path.join(world.folder, "ran-from-npmrc");
    const root = world.project({ private: "1.0.0" }, {
      "a.js": 'const { a } = require("private");\n',
      ...put("private", { version: "1.0.0" }, { "index.js": "exports.a = 1;" }),
    });
    const address = world.registry.address;
    fs.writeFileSync(path.join(root, ".npmrc"), `registry=${address}\n${address.replace("http:", "")}:_authToken=secret-token\nignore-scripts=false\nprefix=${mark}\n`);
    const { code, out } = await world.run(root, "private");
    assert.equal(code, 0);
    assert.ok(world.registry.requests.some(({ url, authorization }) => url.endsWith(".tgz") && authorization === "Bearer secret-token"));
    assert.doesNotMatch(out, /secret-token/);
    assert.equal(fs.existsSync(mark), false);
  });

  it("removes terminal control codes that come from a package", async () => {
    const types = { types: "index.d.ts" };
    world.registry.add("loud", "2.0.0", { "index.d.ts": "/** @deprecated \u001b]0;owned\u0007 \u001b[2J gone */\nexport const a: 1;" }, types);
    const root = world.project({ loud: "1.0.0" }, {
      "a.ts": 'import { a } from "loud";\nexport { a };\nconsole.log(a);\n',
      ...put("loud", { version: "1.0.0", ...types }, { "index.d.ts": "export const a: 1;" }),
    });
    const { out } = await world.run(root, "loud");
    assert.match(out, /deprecated/);
    assert.doesNotMatch(out, /[\u0007\u001b]/);
  });

  it("doesn't start a program that the project calls Git", async () => {
    const mark = path.join(world.folder, "ran-as-git");
    const root = world.project({ thing: "git+https://127.0.0.1:1/thing.git" }, {
      "a.js": 'require("thing");\n',
      ...put("thing", { version: "1.0.0" }, { "index.js": "" }),
    });
    const windows = process.platform === "win32";
    const fake = path.join(root, windows ? "git.cmd" : "git");
    fs.writeFileSync(fake, windows ? `@echo x> "${mark}"\r\n` : `#!/bin/sh\necho x > "${mark}"\n`, { mode: 0o755 });
    fs.appendFileSync(path.join(root, ".npmrc"), `git=${fake.replaceAll("\\", "/")}\n`);
    await world.run(root);
    await world.run(root, "thing");
    assert.equal(fs.existsSync(mark), false);
  });

  it("removes control codes from error messages too", async () => {
    world.registry.add("odd", "2.0.0", { "index.js": "exports.a = 1;" });
    const root = world.project({ odd: "1.0.0" }, {
      "a.js": 'const { a } = require("odd");\n',
      ...put("odd", { version: "1.0.0\u001b[2J\u202e" }, { "index.js": "exports.a = 1;" }),
    });
    const { code, error } = await world.run(root, "odd");
    assert.equal(code, 2);
    assert.match(error, /version that can't be read/);
    assert.doesNotMatch(error, /[\u001b\u202e]/);
  });

  it("explains itself when it can't start", async () => {
    const empty = path.join(world.folder, "empty");
    fs.mkdirSync(empty);
    assert.match((await world.run(empty)).error, /There's no package\.json here/);
    const root = world.project({}, {});
    assert.match((await world.run(root, "missing")).error, /missing isn't installed here/);
    assert.match((await world.run(root, "--nonsense")).error, /nonsense/);
    fs.writeFileSync(path.join(root, ".pnp.cjs"), "");
    assert.match((await world.run(root, "x")).error, /Plug'n'Play/);
  });
});
