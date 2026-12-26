# Contributing

The most useful thing you can send is a wrong answer: an upgrade where the tool
missed a break, or reported one that isn't real. Open an issue with the package,
both versions, and the few lines of code that use it.

To work on it you need Node 20.12 or newer.

```
npm ci --ignore-scripts
npm run types
npm test
```

There's no build step. The source is JavaScript, with types in comments. The
tests start a small npm registry on your own computer, so they don't need the
internet, and they run the real command from start to finish.

| File | What it does |
| --- | --- |
| `src/project.js` | finds your files and TypeScript settings |
| `src/npm.js` | looks up versions and downloads packages |
| `src/programs.js` | compiles your code against either version |
| `src/check.js` | compares the two and collects what's different |
| `src/usage.js` | finds which exports you use |
| `src/explain.js` | turns compiler errors into sentences |
| `src/report.js` | prints the result |

A fix needs a test that fails without it. False alarms go in
`test/false-alarms.test.js`.
