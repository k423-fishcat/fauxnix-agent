# RFC: direct argv and per-call working directories

Tracking: #118 (MCP clients), #131 (native argv), #256 (session lifecycle).

## Why

An agent with a JSON payload or script should not have to turn it into shell
source. Even a quoted argument like `'/a/b'` used to become a Windows path.
Using `cd` to run one command in a second project also changed later calls.

## Contract

- MCP `exec` launches one executable with `file`, optional `args: string[]`
  and optional UTF-8 `stdin`. No shell, expansion, mount conversion in argv,
  or implicit final newline. Close stdin even when empty. Reject Windows batch
  shims. Use the same serialized session, inherited environment, last exit
  status, output budgets, cancellation and result shape as `bash`.
- If the program closes stdin early (e.g. `rg -m 1`), keep its actual exit
  status. On Windows, `exec` checks up to the first 64 KiB of stdout and
  stderr separately. Valid UTF-8 wins; invalid UTF-8 in that sample selects
  GBK for that stream. `FAUXNIX_NATIVE_ENCODING=ansi` forces GBK for both.
  Output limits count UTF-8 bytes after decoding.
- `cwd` on `bash`, `bash_batch` or `exec` is relative to the session unless
  absolute. Validate before executing; apply once, including across batch
  steps. Restore the directory, previous directory and directory stack even
  on failure. A rejected directory skips execution, sets `$?` to 2 and
  respects the caller's stderr byte budget. Batch compile errors still
  leave session state unchanged.
- Quoted values in native argv, assignments and `for` lists are data. Keep
  `case` values and patterns as text. Normalize known paths such as `cd`
  operands even when quoted. Keep `rg --color never` and other option
  values separate from patterns and path globs.
- On timeout or cancellation of a direct Windows `exec`, attempt to stop the
  tree rooted at that invocation's still-running process. Never target the
  shared PowerShell worker or a PID whose process has already exited.

## Non-goals

No shell fallback, binary transport, Job Object guarantee or isolated environment.
No change to the existing library `cwd` option or unscoped session behavior.

## Tests

Exercise the published stdio server with a native argv/stdin probe, output
clipping, timeout, failure, and subsequent calls. Check early stdin closure
and split UTF-8/GBK characters with real child processes. Compare real PowerShell
argument and directory behavior with the expected literals and session state.
