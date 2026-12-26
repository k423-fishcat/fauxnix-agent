# RFC: replace the execution engine between MCP calls

Tracking: #256 (session lifetime), #118 (MCP clients).

## Why

Stdio belongs to the client. A client can refresh configuration yet keep the
same server process. Rebuilding the translator would then leave every open
conversation on the old implementation.

## Contract

- Keep the SDK, tool schemas, stdio connection and server PID stable. Load one
  local execution bundle per active connection. No file watcher or daemon.
  Check for a newly published bundle at the next execution or translation.
- Serialize switches, commands, batches and reset. Never replay a request.
  Transfer only the in-memory shell checkpoint, including unset variables,
  positionals, cwd, session id and last exit. Keep the old worker until the
  replacement passes validation and, for a warm shell, its ready handshake.
- Defer if functions, uncollected jobs or an incomplete checkpoint prevent
  worker replacement. Report pending and failed updates via session status.
  An explicit reload retries the local bundle; it never accepts a path.
- Publish a complete build via same-directory rename. A failed build does not
  replace the active engine. Transport or schema changes still need reconnect.
- Single calls accept the same optional output limits as batches. Report
  truncation in human-readable output without changing captured bytes.

## Tests

Exercise a single stdio connection across two builds, malformed candidates,
in-flight batches, pinned workers, reset, explicit reload, and output clipping.
Measure discovery separately from executing PowerShell.

## Design references

[Vite HMR](https://vite.dev/guide/api-hmr) separates disposal and persistent
data. [Node's CommonJS cache](https://nodejs.org/api/modules.html#requirecache)
can evict a single entry; bundling the engine avoids a mixed dependency graph.
[esbuild](https://esbuild.github.io/api/#write) can return the whole output
before publication. As in [Dev Proxy's stdio mode](https://devblogs.microsoft.com/microsoft365dev/dev-proxy-v2-1-with-configuration-hot-reload-and-stdio-proxying/),
the client-facing transport outlives changes behind it.
