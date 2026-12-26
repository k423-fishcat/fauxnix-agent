# Changelog

## v2.4.0 — 2026-12-26

First independent source snapshot of Fauxnix Agent. The version identifies this checkout, not a release of the upstream npm package.

- Run native executables with literal argument arrays and UTF-8 stdin through MCP `exec`. On Windows, timeouts and cancellation attempt to stop the child tree.
- Set a one-call `cwd` on `bash`, `bash_batch` and `exec`. Preserve directory history across calls and bound diagnostics for rejected paths.
- Preserve path-like text in quoted arguments, loops and case comparisons. Handle quoted drive mounts for `cd` and common ripgrep flags before path globs.
- Preview common file reads without starting PowerShell. Release idle workers and reload compatible execution engines between calls.
- Add Antigravity/agy and dsh setup, instance diagnostics and regression coverage for Windows PowerShell and PowerShell 7.

Based on [upstream commit 2ab1939](https://github.com/20000419/fauxnix/commit/2ab1939). For earlier changes, see the [upstream changelog](https://github.com/20000419/fauxnix/blob/2ab1939/CHANGELOG.md).
