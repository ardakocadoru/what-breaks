# what-breaks

See which lines of your code break before you upgrade an npm package.

![Terminal output. The first command lists 14 outdated packages and how many places in the code each upgrade breaks. The second shows the two lines that zod 4 breaks, with the old and new function signatures.](docs/example.svg)

A changelog lists everything that changed. You probably use a tenth of the
package, so most of the list isn't about you. This tool reads your code and
shows only the part that is.

## Use it

Run this in your project's folder:

```
npx github:ardakocadoru/what-breaks
```

It checks every outdated package and prints one line for each. To see the exact
lines in your code, name a package:

```
npx github:ardakocadoru/what-breaks zod
npx github:ardakocadoru/what-breaks zod@4.1.0
npx github:ardakocadoru/what-breaks react react-dom
```

The part before the name matters. This isn't on the npm registry yet, so a
package called `what-breaks` there would be someone else's.

It works for TypeScript and JavaScript, and needs Node 20.12 or newer and a
`node_modules` folder. Your files aren't changed, and no code from the packages
is run.

## How it works

1. It downloads the new version to a temporary folder.
2. It runs the TypeScript compiler over your code twice, once with the version
   you have and once with the new one.
3. Errors that appear only the second time are caused by the upgrade.

Because it compares two runs, a project that already has type errors is fine.
They're in both, so they cancel out. Plain JavaScript works the same way, since
the compiler can read that too.

If a package has no types of its own, the ones from DefinitelyTyped are used. If
there are none there either, only the names of its exports are compared, and the
report says so.

It also tells you about:

- import paths that stop working, such as `some-package/lib/thing`
- packages that no longer support `require()`
- things you use that are newly marked as deprecated
- a newer Node version, or other packages, that the upgrade needs

## What it can't see

**A function that looks the same but behaves differently.** If `parse()` still
takes a string and returns a number, but rounds differently now, nothing shows
up. So "nothing you use was removed or changed shape" means exactly that. It
doesn't mean the upgrade is safe, and you still need your tests.

Other limits:

- Types can be wrong, or behind the package they describe. The report is only as
  good as they are.
- Each package is checked on its own, with the rest as you have them now.
- Code inside `.vue`, `.svelte`, `.astro` and `.mdx` files isn't read yet. You're
  told how many of them use the package.
- Yarn's Plug'n'Play isn't supported.

## In scripts and CI

`--json` prints everything as JSON. The exit code is 0 if nothing breaks, 1 if
something does, and 2 if something couldn't be checked.

## How accurate is it?

To check, I upgraded zod, react-router-dom, date-fns, chalk and execa for real
in copies of a sample project, and lowdb in a copy of
[json-server](https://github.com/typicode/json-server). Then I ran the compiler
and compared. The tool had pointed at the same lines. It left out two errors
that were only side effects of others, and added lines in test files that
json-server's own settings skip.

If you get a wrong answer, please
[open an issue](https://github.com/ardakocadoru/what-breaks/issues) with the
package, both versions, and the lines that use it.

## License

[MIT](LICENSE). It uses [TypeScript](https://github.com/microsoft/TypeScript)
(Apache-2.0) and [semver](https://github.com/npm/node-semver) (ISC). This project
isn't affiliated with npm, Microsoft, or any package named here.
