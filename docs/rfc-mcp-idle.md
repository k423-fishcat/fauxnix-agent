# RFC: release idle MCP PowerShell workers

Tracking: #256 (session state lifetime).

## Why

Stdio clients can keep many servers open just to list tools. Each prewarmed
PowerShell process costs memory even when the client never executes a command.

## Contract

- One Node server and one isolated session per stdio connection. Start PowerShell
  on the first command that needs it, not discovery, translation, status, reset
  or [simple previews](rfc-mcp-previews.md). Opt into prewarming
  with `FAUXNIX_MCP_PREWARM=1`.
- Release the worker after 120 seconds of inactivity (`FAUXNIX_MCP_IDLE_MS`;
  0 disables). Never interrupt a command or batch. Keep the session id, cwd,
  environment snapshot (including removals), positionals and last status.
- A v2 end frame can opt into eviction with `canIdle: true` after both
  checkpoints succeed. Keep the worker if Node cannot load either checkpoint,
  a shell function exists, a job awaits collection, or the field is absent.
  A fresh prewarmed worker with no commands is always disposable.
- Reset and shutdown still remove the private directory. Releasing a worker
  alone must not trigger the host's orphan-directory cleanup.

## Non-goals

No shared runspace between clients, command replay, automatic termination of
other servers, or change to standalone CLI and library defaults.

## Tests

Exercise stdio startup and reset, expiry and restore, long commands, batches,
functions, jobs, disabled timers, and shutdown against real Windows hosts.
