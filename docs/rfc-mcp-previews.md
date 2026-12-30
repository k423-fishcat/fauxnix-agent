# RFC: common agent reads and ripgrep paths

Tracking: #323 (file previews), #255 (quoted globs).

## Contract

Keep normal translation and batch preflight. At execution only, a simple MCP
`pwd` or single-file `cat`, line `head`/`tail`, numeric `sed -n` preview or
`wc -l`/`wc -c` can skip the PowerShell round trip. Use the session cwd,
standard output limits and list status. Fall back to the existing translation
for expansions, pipes, redirects and missing files. For text reads, defer files
over 1 MiB, BOM and non-UTF-8 handling to the host. `wc -c` uses file size
alone for regular files of any size, regardless of encoding.
Recognize literal drive mounts such as `"/d/my project/a.ts"` as file operands
in both paths. Quoting protects spaces and wildcard characters.

For native `rg`, expand plain unquoted path operands like `src/*.ts` and
`src/{a,b}.ts` at execution. Keep search expressions, option values and quoted
words intact. Use [ripgrep filters](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md)
such as `rg -g '*.ts' pattern src` for recursive searches.

For `rg … | head -N` with literal arguments, the host runs ripgrep once and
replays only the prefix needed by `head`. The limit applies across files,
not per file as in `rg -m N`. The search still completes so later file errors
reach stderr. Assignments, redirections, shell functions and more complex
pipelines retain the normal translation. `FAUXNIX_MCP_PREVIEW=0` also disables
this optimization.

## Cold starts

When the Windows .NET Framework compiler is available, build the two host
helpers once and embed the assembly in the MCP engine. Each session loads
its own copy via [Add-Type -LiteralPath](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/add-type?view=powershell-7.5).
Keep the source definitions for hosts without a usable prebuilt assembly.

## Tests

Compare actual MCP results to the PowerShell path. Include mixed line endings,
non-ASCII, byte limits, state changes, failed batch preflight, glob no-match,
filenames with spaces and quoted patterns.
