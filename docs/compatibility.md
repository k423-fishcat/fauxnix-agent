# Compatibility notes

## Prefer the shortest path

Use `exec` for an executable and literal arguments. Use `bash` for pipes, redirects, session variables, shell builtins and Windows batch shims. A `bash` call accepts Bash-style input directly, without an outer shell command.

| Input | Meaning |
| --- | --- |
| `cd "/d/my project"` | A directory operand. Converts the mount to a Windows path. |
| `wc -c "/d/my project/src"/*.ts` | Converts the drive mount and expands the unquoted wildcard. Quoting the entire path makes the star literal. |
| `git -C "D:/my project" status` | A quoted native argument. Uses Windows path syntax. |
| `git -C '/d/my project' status` | Passes the literal string to Git, which may not recognize the mount. |
| `rg --color never -l -F '/a/b' src/*.ts` | Keeps the pattern literal and expands the unquoted file glob. |
| `rg -n -g '*.ts' pattern src` | Leaves recursive filtering to ripgrep. |

An unmatched Windows glob can produce `os error 123` alongside valid matches.
MCP adds a hint without rewriting the command, stderr or exit code.
Use `rg -n -g '*.ts' --max-depth 1 pattern src` for a single directory.

`2>/dev/null` suppresses only the diagnostics of the stage it follows.
`cat missing | cat 2>/dev/null` still reports the first `cat`'s error.
`npm run build 2>&1 | tail -30` sends both streams to `tail`. As in Bash,
the last stage sets the exit status; check the build separately if its status matters.

Use `tag=blue; printf NEW > "report-$tag.txt"` to write a computed filename.
Targets expand when the command runs, including inside a loop. Skipped
branches never open their files. Quote paths with spaces; unset variables
and ambiguous targets fail before opening that path. For a command
substitution or parameter modifier, assign the result to a variable first,
then redirect with `> "$file"`.

Quoted text in `for` lists stays literal. Bare mounts still convert in native argument lists. The `exec` tool never converts argv.

A heredoc replaces the input of its own pipeline stage, even after a pipe. For a literal heredoc use a quoted delimiter, for example:

```bash
node - <<'JS'
console.log('$HOME /tmp/x');
JS
```

Windows batch files use `cmd.exe`. The translator rejects arguments it cannot preserve, including percent signs, embedded double quotes and line breaks. To pass these values directly, invoke the underlying executable with `exec`.

## Session and output

- When a program such as `rg -m 1` stops reading stdin early, both `exec` and `bash` keep its exit code. On Windows, `exec` checks the first 64 KiB of stdout and stderr separately. It prefers UTF-8 and falls back to GBK if the sample is invalid UTF-8. Set `FAUXNIX_NATIVE_ENCODING=ansi` at launch to force GBK on both streams.
- `< file` preserves CRLF, empty lines and the final newline for text input. `wc -l` counts LF bytes in a file, including when redirected; `wc -c` reports its original byte length. Neither requires decoding.
- Pipes also count LF: `printf 'a\nb' | wc -l` prints `1`. At EOF, `read` assigns any partial line and returns status 1. A blank line ending in LF succeeds.
- `head -c` and `tail -c` select file bytes or UTF-8 pipeline bytes. Output is text: a character cut at the boundary is omitted. For example, `printf 甲乙 | head -c 3` prints `甲`. With a single literal filename or `< file`, MCP can read up to 64 KiB of ASCII directly. An ambiguous UTF-8 or GBK boundary uses the full decoder.
- A call-scoped `cwd` may be absolute or relative to the session. It restores the directory, previous directory and directory stack, not environment changes. A failed directory check runs nothing and sets `$?` to 2.
- Use `stdout_limit_bytes` and `stderr_limit_bytes` to lower output budgets. For a file's size use `wc -c`; do not infer it from displayed text.
- The text view shows up to 16 KiB of data per stream or the requested limit, whichever is smaller. A marker separates the first and last bytes. If a batch exceeds this allowance, its steps share preview space equally. `structuredContent` still returns the original prefixes in execution order (up to 256 KiB stdout and 64 KiB stderr). `truncated` refers to those raw streams, not a shortened text preview. `stdoutTruncated` and `stderrTruncated` identify affected streams when present.
- With one literal filename, MCP can run `wc -l` and `wc -c` without PowerShell regardless of file size or encoding. Text previews accept UTF-8 files up to 1 MiB without a BOM. For larger logs, `tail -20 app.log` can read just the last 16 KiB if all requested lines fit and are ASCII. Otherwise it falls back to the [configured PowerShell host](powershell-7.md).
- The worker is released after 120 idle seconds by default. Set `FAUXNIX_MCP_IDLE_MS=0` in the server launch environment to disable release. Use `fauxnix_session` with `release` to keep recoverable state or `reset` to clear it.
- For a batch, use inline `sed -e` rather than `sed -f`. All steps must compile before execution.
- Closing the MCP connection cancels active commands and drops queued requests. Cancellation does not roll back side effects. See [process lifetime and security](../SECURITY.md#kill-semantics).

## Further reading

The [command reference](command-specs.md) details supported flags and known limits. See the design notes on [direct argv](rfc-mcp-exec.md), [batch plans](rfc-mcp-batch-plans.md), [previews](rfc-mcp-previews.md) and [engine reloads](rfc-mcp-engine.md). Older RFCs, issue numbers and benchmarks document upstream development and may describe prior versions.
