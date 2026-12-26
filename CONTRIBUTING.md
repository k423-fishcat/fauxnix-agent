# Contributing

Work from a Windows checkout with Node.js 22.20.0 or newer. Use a branch and keep each change focused on one behavior.

```powershell
npm ci
npm run typecheck
npm run typecheck:test
npm run release:check
npm test -- --dir test
```

For a focused change, start with the relevant Vitest files. Rebuild before testing the bundled MCP entry. Run `npm run test:package` when changing packaging, dependencies, launchers or the build scripts. The package check rebuilds `dist`; use a separate checkout if your agent depends on that directory.

The Windows x64 Desktop reference job requires Git Bash and ripgrep (`rg.exe` on PATH). Without ripgrep, Vitest omits the native search test from its count.

## What to include in a pull request

- A minimal reproducer with the actual command, argv or MCP input, expected output and exit status.
- Regression tests for the affected boundary. For quoting changes compare what the target executable receives, not only the PowerShell translation.
- The Node version and PowerShell edition tested. Windows CI covers Desktop and Core; portable tests exercise platform-independent behavior.
- A short [design note](docs/rfc-template.md) before changing language syntax, session semantics, native argv, redirects or the host protocol.

The command-line binary remains `fauxnix`. The package is marked private to prevent accidental registry publication. Use this repository's source and lockfile, not the upstream npm package, to reproduce issues.

For security reports, see [SECURITY.md](SECURITY.md).
