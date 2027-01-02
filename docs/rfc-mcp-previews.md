# RFC: common agent reads and ripgrep paths

Tracking: #323 (file previews), #255 (quoted globs).

## Contract

Keep normal translation and batch preflight. At execution only, a simple MCP
`pwd` or single-file `cat`, `head`/`tail`, numeric `sed -n` preview or
`wc -l`/`wc -c` can skip the PowerShell round trip. Use the session cwd,
standard output limits and list status. Fall back to the existing translation
for expansions, pipes, output redirects and missing files. A single literal
`< file` is eligible for byte previews and `wc -l`/`wc -c` (without the
filename in the count). Full text previews accept
UTF-8 files up to 1 MiB without a BOM. For regular files of any size or
encoding, `wc -c` uses file size and `wc -l` counts raw LF in chunks of up
to 256 KiB. Check cancellation and timeout between reads. If the length
changes during the scan, discard the partial count and use the host.
Recognize literal drive mounts such as `"/d/my project/a.ts"` as file operands
in both paths. Quoting protects spaces and wildcard characters.

For `head -c N` and `tail -c N` with unsigned counts up to 64 KiB, read
just the requested bytes and check for ASCII. Preserve CRLF. For a suffix,
also check the preceding byte: a GBK lead byte can consume what looks like
an ASCII character. Use the host if the read is short, the suffix moved or
the encoding is ambiguous. The PowerShell commands use the same bounded
probe before falling back to whole-file UTF-8/GBK decoding.

For larger files, `tail -N` (including the default ten lines) probes only the
last 16 KiB, requesting one extra byte to detect growth. Use the ASCII suffix
after skipping one possible GBK continuation byte. Require a line boundary
before all requested lines; a partial first line never counts. Normalize CRLF
and CR to LF and emit a final LF as the host does. Fall back to the host for
short reads, growth, insufficient lines, NUL or non-ASCII in the selected text.

For native `rg`, expand plain unquoted path operands like `src/*.ts` and
`src/{a,b}.ts` at execution. Keep search expressions, option values and quoted
words intact. Use [ripgrep filters](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md)
such as `rg -g '*.ts' pattern src` for recursive searches.

For `rg … | head -N` with literal arguments, the host runs ripgrep once and
replays only the prefix needed by `head`. Empty matches count as lines;
NUL-delimited output uses the ordinary pipeline. The limit applies across files,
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
