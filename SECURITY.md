# Security

Please report a vulnerability privately, through **Security → Report a
vulnerability** on GitHub. Don't open a public issue for it.

These are promises, so breaking one counts as a vulnerability:

- No code from a package you check is ever run. That covers install scripts,
  and scripts of dependencies that come from a Git address.
- Your project's files aren't changed.
- Nothing about your code leaves your computer. The only requests are the ones
  npm makes to look up and download packages.
- Registry tokens from `.npmrc` go to npm only, and are never printed.

Only the latest version gets fixes.
