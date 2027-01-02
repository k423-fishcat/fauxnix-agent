# Connect an MCP client

Build once with `npm ci` in a [local checkout](../../README.md#start-from-source). Run the installer for the client you use. It launches the built server over stdio using absolute paths, so a client can start in any project directory.

| Client | Run in the checkout | Default configuration |
| --- | --- | --- |
| Codex | `node dist/index.js install --codex` | `~/.codex/config.toml` |
| Claude Code (CLI and local Code tab) | `node dist/index.js install --claude` | `~/.claude.json` |
| Claude Desktop (Chat) | `node dist/index.js install --claude-desktop` | `%APPDATA%\Claude\claude_desktop_config.json` |
| OpenCode | `node dist/index.js install --opencode` | `~/.config/opencode/opencode.json` |
| Kimi Code | `node dist/index.js install --kimi` | `~/.kimi-code/mcp.json` |
| Qwen Code | `node dist/index.js install --qwen` | `~/.qwen/settings.json` |
| Antigravity / agy | `node dist/index.js install --agy` | `~/.gemini/config/mcp_config.json` |
| dsh | `node dist/index.js install --dsh` | `~/.dsh/cordis.patch.yml` |

For dsh, the installer looks for existing web and headless profile patches first. If another tool generates your configuration, update its source rather than editing the generated file.

OpenCode upgrades keep settings such as `enabled`, `environment` and `timeout`.

Restart the client. Use `node dist/index.js doctor` to inspect the installation. If you move the checkout or change Node installations, check the saved paths.

## Claude Code and desktop Chat

Use `--claude` for the [CLI and local Code tab](https://code.claude.com/docs/en/desktop). They share a user configuration file. If you set `CLAUDE_CONFIG_DIR`, run the installer with the same setting so it writes `.claude.json` in that directory.

[Desktop Chat](https://modelcontextprotocol.io/docs/develop/connect-local-servers) uses a separate file. Fully quit Claude Desktop before editing it. If the [Windows MSIX profile](https://github.com/anthropics/claude-code/issues/26073) exists at `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude`, the installer and `doctor` use that folder instead of `%APPDATA%\Claude`.

To configure both files at once:

```powershell
node dist/index.js install --claude --claude-desktop
node dist/index.js doctor
```

Reopen Claude Desktop and start a new CLI session. Run `/mcp` in Claude Code to check that `fauxnix` is connected. In Chat, ask Claude to call `fauxnix_session` with `{"action":"status"}`.

MCP setup does not require the experimental shell launcher. Run `install --claude-shell` or `install --claude-shell-off` separately. Adding `--help` prints usage without changing the launcher.

## Keep two installations

To try this fork alongside an existing `fauxnix` server, skip the installer and add a **separate** stdio entry. Find the two absolute paths in PowerShell:

```powershell
node -p "process.execPath"
(Resolve-Path dist/index.js).Path
```

For example, append the following table to your Codex configuration, substituting your paths. Do not replace the rest of the file.

```toml
[mcp_servers.fauxnix_agent]
command = 'C:\Program Files\nodejs\node.exe'
args = ['D:\tools\fauxnix-agent\dist\index.js', 'mcp']
```

For clients with an `mcpServers` object, merge this entry:

```json
{
  "mcpServers": {
    "fauxnix_agent": {
      "command": "C:/Program Files/nodejs/node.exe",
      "args": ["D:/tools/fauxnix-agent/dist/index.js", "mcp"]
    }
  }
}
```

The installer and doctor look for the standard name. For a custom entry, verify it from the client's tool list instead.

## First calls

Call `fauxnix_session` with `{"action":"status"}`. On a fresh default connection, PowerShell need not be running. Run these two checks from the same client.

**1. Literal arguments.** Call `exec` with:

```json
{
  "file": "node",
  "args": ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "/a/b", "$HOME", "", "a b"]
}
```

Expected output: `["/a/b","$HOME","","a b"]`. Do not add extra quotes to array elements. Use `stdin` for long scripts.

**2. Read a repository.** Call `bash_batch` with the path to your checkout:

```json
{
  "cwd": "D:/tools/fauxnix-agent",
  "steps": [
    { "id": "branch", "command": "git status --short --branch" },
    { "id": "preview", "command": "head -5 src/index.ts" },
    { "id": "size", "command": "wc -c src/index.ts" }
  ]
}
```

Inspect `structuredContent.steps`. Each step has its own result, but the time and output limits cover the entire batch. A later `bash` call with `{"command":"pwd"}` should show the original session directory.

## Updates

After pulling a new revision, run `npm ci` and reconnect the client. Compatible engine-only rebuilds can be picked up between calls. A session with live functions or jobs may defer that update. New MCP tools or parameters always require reconnecting.
