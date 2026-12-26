# Compatibility notes

## Prefer the shortest path

Use `exec` for an executable and literal arguments. Use `bash` for pipes, redirects, session variables, shell builtins and Windows batch shims. A `bash` call accepts Bash-style input directly, without an outer shell command.

| Input | Meaning |
| --- | --- |
| `cd "/d/my project"` | A directory operand. Converts the mount to a Windows path. |
| `git -C "D:/my project" status` | A quoted native argument. Uses Windows path syntax. |
| `git -C '/d/my project' status` | Passes the literal string to Git, which may not recognize the mount. |
| `rg --color never -l -F '/a/b' src/*.ts` | Keeps the pattern literal and expands the unquoted file glob. |
| `rg -n -g '*.ts' pattern src` | Leaves recursive filtering to ripgrep. |

Quoted text in `for` lists stays literal. Bare mounts still convert in native argument lists. The `exec` tool never converts argv. For a literal heredoc use a quoted delimiter, for example:

```bash
node - <<'JS'
console.log('$HOME /tmp/x');
JS
```

Windows batch files use `cmd.exe`. The translator rejects arguments it cannot preserve, including percent signs, embedded double quotes and line breaks. To pass these values directly, invoke the underlying executable with `exec`.

## Session and output

- A call-scoped `cwd` may be absolute or relative to the session. It restores the directory, previous directory and directory stack, not environment changes. A failed directory check runs nothing and sets `$?` to 2.
- Use `stdout_limit_bytes` and `stderr_limit_bytes` to lower output budgets. For a file's size use `wc -c`; do not infer it from displayed text.
- Small UTF-8 file previews can avoid starting PowerShell. Windows defaults to PowerShell 5.1; see the [PowerShell 7 guide](powershell-7.md) for host selection.
- The worker is released after 120 idle seconds by default. Set `FAUXNIX_MCP_IDLE_MS=0` in the server launch environment to disable release. Use `fauxnix_session` with `release` to keep recoverable state or `reset` to clear it.
- For a batch, use inline `sed -e` rather than `sed -f`. All steps must compile before execution.
- Cancellation does not roll back side effects. See [process lifetime and security](../SECURITY.md#kill-semantics).

## Further reading

The [command reference](command-specs.md) details supported flags and known limits. See the design notes on [direct argv](rfc-mcp-exec.md), [batch plans](rfc-mcp-batch-plans.md), [previews](rfc-mcp-previews.md) and [engine reloads](rfc-mcp-engine.md). Older RFCs, issue numbers and benchmarks document upstream development and may describe prior versions.
