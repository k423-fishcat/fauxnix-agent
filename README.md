# Fauxnix Agent

[简体中文](README.zh-CN.md) · [MCP examples](docs/examples/README.md) · [Command reference](docs/command-specs.md) · [Security](SECURITY.md)

Run commands on Windows from an AI agent without hand-escaping PowerShell. Use Bash syntax for a pipeline, or send an argument array and UTF-8 input straight to an executable. No WSL required.

For example, this **`exec`** request prints `$HOME /tmp/x` literally. No shell expands the variable or rewrites the path.

```json
{
  "file": "node",
  "args": ["-"],
  "stdin": "const value = '$HOME /tmp/x';\nconsole.log(value);"
}
```

## Start from source

Use Windows, Git, Node.js **22.20.0 or newer** with npm, and Windows PowerShell 5.1 or [PowerShell 7](docs/powershell-7.md). The commands below run in PowerShell.

```powershell
git clone https://github.com/k423-fishcat/fauxnix-agent.git
cd fauxnix-agent
npm ci
node dist/index.js check
node dist/index.js 'printf "hello\n" | head -1'
```

`npm ci` builds the CLI and MCP server. The last command should print `hello`. This fork is distributed from GitHub; the npm package `fauxnix-cli` installs the original project.

## Connect an agent

Run the installer and `doctor` from the checkout, then restart your client. For example, for Codex:

```powershell
node dist/index.js install --codex
node dist/index.js doctor
```

For **Claude Code**, replace `--codex` with `--claude`. This covers the CLI and local sessions in the desktop app's Code tab. Add `--claude-desktop` to include desktop Chat. See [Claude setup and verification](docs/examples/README.md#claude-code-and-desktop-chat).

The installer writes an absolute Node path and the path to this checkout's `dist/index.js`. Keep the directory in place. If another installation already provides an MCP server named `fauxnix`, [use a separate name](docs/examples/README.md#keep-two-installations) to try both. For other clients see the [setup guide](docs/examples/README.md).

**Trust boundary:** commands run as your Windows user. Use your client's approval controls. A direct `exec` call skips shell parsing, not the program's own interpretation of its arguments.

## Which tool should the agent call?

| Tool | Use it for | Example input |
| --- | --- | --- |
| `bash` | A command, pipeline, redirect or batch shim | `{"command":"git status --short","cwd":"D:/work"}` |
| `exec` | One executable, literal argv, regexes or scripts | `{"file":"rg","args":["-F","/a/b","src"]}` |
| `bash_batch` | Known steps in one request | `{"steps":[{"command":"pwd"},{"command":"git diff --stat"}]}` |
| `fauxnix_translate` | Inspect generated PowerShell without running it | `{"command":"head -20 README.md"}` |
| `fauxnix_session` | Inspect or manage the session | `{"action":"status"}` |

- **Directories.** Set `cwd` for a one-off project switch. A batch starts there once; `cd` affects later steps. The original directory and directory history return even after a failed command. Without `cwd`, `cd` persists. Exports and `$?` persist either way.
- **Arguments.** Use `D:/work` in native argv. `cd` and `cwd` also accept `/d/work`. With `exec`, pass one string per argument, no shell quotes. Stdin ends at EOF without an added newline. Use `bash` for `.cmd` and `.bat` shims.
- **Search.** For independent queries use `stop_on_error: false` in `bash_batch`: `rg` exits 1 when nothing matches. Keep the default for dependent steps. Before a pipe, `2>/dev/null` suppresses diagnostics and `2>&1` merges them into the input of the next stage.
- **Large logs.** Prefer `wc -l app.log` to `cat app.log | wc -l`. MCP counts line feeds in chunks without decoding the file or starting PowerShell. To inspect just the beginning or end, use `head -c 64 app.log` or `tail -c 64 app.log`. An ASCII preview of up to 64 KiB can skip the full read.
- **Output.** Long text previews show the beginning and end. For exact output use `structuredContent` and check `exitCode`, `timedOut`, `cancelled` and `truncated`. Default caps are 256 KiB stdout and 64 KiB stderr, shared across a batch. The default timeout is 120 seconds.
- **Compatibility.** Bash syntax is translated to PowerShell, not executed by GNU Bash. Check the [supported commands](docs/command-specs.md) and [known differences](docs/compatibility.md) before porting a script.

## Development and origin

This checkout is **v2.4.0**. **110 translated commands · 2,156 automated tests** in the Windows x64 reference configuration. See [contributing](CONTRIBUTING.md) for local checks and [the changelog](CHANGELOG.md) for changes in this fork.

Compare two built checkouts with `node scripts/benchmark-runtime-workloads.mjs D:/baseline .`. The benchmark checks output and times warm sessions, including a 256 KiB host response, `wc -l` on 8 MiB and `tail -20` on 1 MiB and 8 MiB logs. Timings exclude startup, translation and MCP transport.

Based on [20000419/fauxnix at 2ab1939](https://github.com/20000419/fauxnix/tree/2ab1939) and its contributors. This independent source snapshot preserves the original [MIT license](LICENSE). Historical benchmarks and numbered upstream RFC references refer to the original project.
