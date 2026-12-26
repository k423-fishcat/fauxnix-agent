import { statSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { clipUtf8 } from './utf8.js';
import type { BatchExecResult, ExecOptions, ExecResult } from './executor.js';
import type { BatchStepInput, BatchCompileError } from './mcp-engine.js';
import { McpRuntime } from './mcp-runtime.js';
import { packageVersion } from './version.js';

const TOOL_NAME = process.env.FAUXNIX_TOOL_NAME || 'bash';
const BATCH_TOOL_NAME = TOOL_NAME + '_batch';
const EXEC_TOOL_NAME = TOOL_NAME === 'exec' ? 'fauxnix_exec' : 'exec';
// Text and structured output both appear in the JSON response. Leave room for
// worst-case JSON escaping below the official stdio client's 10 MiB limit.
const MCP_STDOUT_LIMIT = 262_144;
const MCP_STDERR_LIMIT = 65_536;

export function mcpIdleMs(raw: string | undefined): number {
  const ms = Number(raw);
  return raw?.trim() && Number.isInteger(ms) && ms >= 0 && ms <= 2_147_483_647
    ? ms : 120_000;
}

const EXEC_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const TRANSLATE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SESSION_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const TOOL_DESCRIPTION = `Write Bash directly on Windows. Do not wrap in bash -c or pwsh -Command. Use D:/work paths, especially for quoted native arguments; cd also accepts /d/work. Pipes, redirects, &&/||, $(...), loops and heredocs work; use <<'EOF' for literal multiline text.
Prefer ${EXEC_TOOL_NAME} for exact native arguments or stdin, ${BATCH_TOOL_NAME} for known sequences. cd, exports, unset, $?, positionals and functions persist. Use cwd for one call instead of cd.
Preview with head -40 file or sed -n '20,60p' file. Search recursively with rg -n -g '*.ts' pattern src. Use wc -c for exact bytes. Check structuredContent for exitCode, timedOut, cancelled and truncated (256 KiB stdout, 64 KiB stderr).`;

const BATCH_TOOL_DESCRIPTION = `Run up to 32 planned Bash commands in one MCP round trip. All steps compile before execution, then run serially in the same session. cwd applies once; cd affects later steps. Use inline sed -e, not sed -f. Stops on nonzero by default. Timeout and output budgets cover the whole batch. Use wc -c for exact bytes; use separate ${TOOL_NAME} calls if later steps depend on interpreting earlier output.`;

const EXEC_TOOL_DESCRIPTION = `Run one native executable directly, without a shell. Pass each argument as a separate string, with no shell quoting or path conversion. Use for JSON, regexes, scripts and literal stdin. Example: file=node, args=["-"], stdin="console.log('$HOME')". Inherits session cwd and environment, updates $?. Use ${TOOL_NAME} for pipes, redirects, builtins and .cmd/.bat shims. Same output limits and result as ${TOOL_NAME}.`;

const callCwd = z.string().min(1).optional().describe(
  'Starting directory for this call only (D:/work, /d/work or relative to session cwd). Restores directory history, not exports or $?.',
);
const singleOptions = {
  cwd: callCwd,
  stdout_limit_bytes: z.number().int().min(0).max(MCP_STDOUT_LIMIT).optional(),
  stderr_limit_bytes: z.number().int().min(0).max(MCP_STDERR_LIMIT).optional(),
  timeout_ms: z.number().int().min(1000).max(600_000).optional().describe('Timeout in milliseconds (default 120000)'),
};

async function singleCommand(
  sessionId: string,
  input: z.infer<z.ZodObject<typeof singleOptions>>,
  signal: AbortSignal,
  run: (opts: ExecOptions) => Promise<ExecResult>,
) {
  try {
    const result = await run({
      callCwd: input.cwd, timeoutMs: input.timeout_ms, signal,
      stdoutLimit: input.stdout_limit_bytes ?? MCP_STDOUT_LIMIT,
      stderrLimit: input.stderr_limit_bytes ?? MCP_STDERR_LIMIT,
    });
    return bashToolResult(result, sessionId, Boolean(result.infrastructureError || result.spawnError));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const clipped = clipUtf8(message, input.stderr_limit_bytes ?? MCP_STDERR_LIMIT);
    return bashToolResult({
      stdout: '', stderr: clipped.text,
      exitCode: 2, timedOut: false, cancelled: false, truncated: clipped.truncated,
    }, sessionId, true);
  }
}

function batchStepStatus(
  r: ExecResult,
): 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'infrastructure_error' {
  if (r.spawnError || r.infrastructureError) return 'infrastructure_error';
  if (r.cancelled) return 'cancelled';
  if (r.timedOut) return 'timed_out';
  return r.exitCode === 0 ? 'completed' : 'failed';
}

export function batchToolResult(
  inputs: BatchStepInput[],
  batch: BatchExecResult,
  sessionId: string,
) {
  const steps = inputs.map((input, index) => {
    const result = batch.results[index];
    if (!result) return { index, ...(input.id ? { id: input.id } : {}), status: 'skipped' as const };
    return {
      index,
      ...(input.id ? { id: input.id } : {}),
      status: batchStepStatus(result),
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      truncated: result.truncated,
    };
  });
  const text = steps
    .map((step, index) => {
      const label = '[' + String(index + 1) + '/' + String(steps.length) + (step.id ? ' ' + step.id : '') + ']';
      if (step.status === 'skipped') return label + ' skipped';
      const result = batch.results[index];
      return label + ' ' + step.status + ' (exit ' + String(result.exitCode) + ')\n' + formatBashText(result);
    })
    .join('\n');
  const structuredContent = {
    schemaVersion: 1 as const,
    sessionId,
    preflightOk: true,
    stopReason: batch.stopReason,
    stepsRequested: inputs.length,
    stepsCompleted: batch.results.length,
    timedOut: batch.stopReason === 'timed_out',
    cancelled: batch.stopReason === 'cancelled',
    truncated: batch.results.some((result) => result.truncated),
    steps,
  };
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent,
    ...(batch.stopReason === 'infrastructure' ? { isError: true as const } : {}),
  };
}

function batchDiagnostic(message: string, limit = MCP_STDERR_LIMIT) {
  const { text, truncated } = clipUtf8(message, limit);
  return { text: truncated ? text + '\n[fauxnix: output truncated]' : text, truncated };
}

export function batchCompileErrorResult(
  inputs: BatchStepInput[],
  error: BatchCompileError,
  sessionId: string,
  stderrLimit = MCP_STDERR_LIMIT,
) {
  const clipped = batchDiagnostic(error.message, stderrLimit);
  return {
    content: [{ type: 'text' as const, text: clipped.text }],
    structuredContent: {
      schemaVersion: 1 as const,
      sessionId,
      preflightOk: false,
      stopReason: 'compile_error' as const,
      truncated: clipped.truncated,
      stepsRequested: inputs.length,
      stepsCompleted: 0,
      failedStep: error.stepIndex,
      steps: inputs.map((input, index) => ({
        index,
        ...(input.id ? { id: input.id } : {}),
        status: index === error.stepIndex ? ('compile_error' as const) : ('skipped' as const),
      })),
    },
    isError: true as const,
  };
}

export function formatBashText(
  r: Pick<ExecResult, 'stdout' | 'stderr' | 'exitCode' | 'timedOut' | 'cancelled'> & { truncated?: boolean },
): string {
  const parts: string[] = [];
  if (r.stdout.length) parts.push(r.stdout.replace(/\n$/, ''));
  if (r.stderr.length) parts.push(r.stderr.replace(/\n$/, ''));
  if (r.truncated) parts.push('[fauxnix: output truncated]');
  if (r.cancelled) parts.push('Cancelled');
  else if (r.timedOut) parts.push('Exit code: 124');
  else if (r.exitCode !== 0) parts.push('Exit code: ' + r.exitCode);
  return parts.length ? parts.join('\n') : '(no output)';
}

export function bashToolResult(r: ExecResult, sessionId: string, infra: boolean) {
  const structuredContent = {
    schemaVersion: 1 as const,
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    cancelled: r.cancelled,
    truncated: r.truncated,
    sessionId,
  };
  return {
    content: [{ type: 'text' as const, text: formatBashText(r) }],
    structuredContent,
    ...(infra ? { isError: true as const } : {}),
  };
}

/** Packed FAUXNIX_POS uses char-30 separators (same as array sidecar). */
const POS_SEP = '\x1e';

export function positionalCountFromEnv(env: Record<string, string>): number {
  let packed: string | undefined;
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === 'FAUXNIX_POS') {
      packed = v;
      break;
    }
  }
  if (packed == null || packed === '') return 0;
  return packed.split(POS_SEP).length;
}

export function formatSessionStatus(session: {
  cwd: string | null;
  env: Record<string, string>;
  id: string;
  powerShellPid?: number;
  workerHold?: string;
  idleMs?: number;
}, commandCount?: number): string {
  const envKeys = Object.keys(session.env).sort();
  const modified = statSync(new URL(import.meta.url), { throwIfNoEntry: false })?.mtimeMs;
  const updated = modified !== undefined && modified > Date.now() - process.uptime() * 1000;
  return (
    'cwd: ' +
    (session.cwd ?? '(inherit from server start)') +
    '\nenv keys: ' +
    (envKeys.length ? envKeys.join(', ') : '(none tracked)') +
    '\npositionals: ' +
    positionalCountFromEnv(session.env) +
    '\nsession: ' +
    session.id +
    '\nserver: ' + packageVersion + ' (PID ' + process.pid + ')' +
    (updated ? ' — newer build on disk; restart this MCP connection' : '') +
    '\nPowerShell: ' + (session.powerShellPid ? 'PID ' + session.powerShellPid : 'not running') +
    (session.workerHold ? ' — retained: ' + session.workerHold : '') +
    '\nidle timeout: ' + (session.idleMs ? session.idleMs + ' ms' : 'disabled') +
    (commandCount === undefined ? '' : '\ncommands registered: ' + commandCount)
  );
}

export async function startMcpServer(): Promise<void> {
  process.env.FAUXNIX_ARG0 = TOOL_NAME;
  const server = new McpServer(
    { name: 'fauxnix', version: packageVersion },
    { capabilities: { tools: {} } },
  );
  const prewarm = process.env.FAUXNIX_MCP_PREWARM === '1';
  const runtime = new McpRuntime(mcpIdleMs(process.env.FAUXNIX_MCP_IDLE_MS), prewarm);
  const input = process.stdin;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      input.removeListener('end', onShutdown);
      input.removeListener('close', onShutdown);
      process.removeListener('SIGINT', onShutdown);
      process.removeListener('SIGTERM', onShutdown);
      // Schedule cleanup after storing the promise so transport.close callbacks
      // can request shutdown again without disposing the session twice.
      shutdownPromise = Promise.resolve().then(async () => {
        try {
          await runtime.dispose();
        } finally {
          try {
            await server.close();
          } catch {
            /* best effort, including partially connected transports */
          }
        }
      });
    }
    return shutdownPromise;
  };
  const onShutdown = () => {
    void shutdown().catch(() => undefined);
  };

  // Register before the cold-start prewarm: a signal during prewarm must
  // still dispose the host and its private state directory (#256).
  process.on('SIGINT', onShutdown);
  process.on('SIGTERM', onShutdown);
  try {
    await runtime.start();
    if (shutdownPromise) {
      await shutdownPromise;
      return;
    }

    server.tool(
      TOOL_NAME,
      TOOL_DESCRIPTION,
      {
        command: z.string().describe('The bash-style command line to run'),
        ...singleOptions,
      },
      EXEC_ANNOTATIONS,
      (input, extra) => runtime.use(({ engine, session }) =>
        singleCommand(session.id, input, extra.signal, opts => session.run(engine.compileCommand(input.command), opts))),
    );

    server.tool(
      EXEC_TOOL_NAME,
      EXEC_TOOL_DESCRIPTION,
      {
        file: z.string().min(1).describe('Executable name on PATH or native path, e.g. git, node, D:/bin/tool.exe'),
        args: z.array(z.string()).optional().describe('Literal argv, excluding the executable. No added quotes.'),
        stdin: z.string().optional().describe('UTF-8 text, then EOF. No newline added. Omit for immediate EOF.'),
        ...singleOptions,
      },
      EXEC_ANNOTATIONS,
      (input, extra) => runtime.use(({ session }) =>
        singleCommand(session.id, input, extra.signal, opts => session.exec(input.file, input.args ?? [], input.stdin, opts))),
    );

    server.tool(
      BATCH_TOOL_NAME,
      BATCH_TOOL_DESCRIPTION,
      {
        cwd: callCwd,
        steps: z
          .array(
            z.object({
              id: z.string().min(1).max(64).optional().describe('Optional short step label'),
              command: z.string().min(1).max(16384).describe('Bash-style command for this step'),
            }),
          )
          .min(1)
          .max(32)
          .describe('Ordered workflow steps; all are compiled before execution begins'),
        stop_on_error: z
          .boolean()
          .optional()
          .default(true)
          .describe('Stop after the first nonzero exit (default true)'),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(600_000)
          .optional()
          .describe('Total timeout for the complete batch (default 120000)'),
        stdout_limit_bytes: z
          .number()
          .int()
          .min(0)
          .max(MCP_STDOUT_LIMIT)
          .optional()
          .describe('Total stdout budget shared by every step (default 262144)'),
        stderr_limit_bytes: z
          .number()
          .int()
          .min(0)
          .max(MCP_STDERR_LIMIT)
          .optional()
          .describe('Total stderr budget shared by every step (default 65536)'),
      },
      EXEC_ANNOTATIONS,
      (
        { steps, cwd, stop_on_error, timeout_ms, stdout_limit_bytes, stderr_limit_bytes },
        extra,
      ) => runtime.use(async ({ engine, session }) => {
        try {
          const compiled = engine.compileBatchSteps(steps);
          const result = await session.runBatch(compiled, {
            callCwd: cwd,
            stopOnError: stop_on_error,
            timeoutMs: timeout_ms,
            stdoutLimit: stdout_limit_bytes ?? MCP_STDOUT_LIMIT,
            stderrLimit: stderr_limit_bytes ?? MCP_STDERR_LIMIT,
            signal: extra.signal,
          });
          return batchToolResult(steps, result, session.id);
        } catch (e) {
          if (e instanceof engine.BatchCompileError) {
            return batchCompileErrorResult(steps, e, session.id, stderr_limit_bytes);
          }
          const message = e instanceof Error ? e.message : String(e);
          const clipped = batchDiagnostic(message, stderr_limit_bytes);
          return {
            content: [{ type: 'text' as const, text: clipped.text }],
            structuredContent: {
              schemaVersion: 1 as const,
              sessionId: session.id,
              preflightOk: false,
              stopReason: 'infrastructure' as const,
              stepsRequested: steps.length,
              stepsCompleted: 0,
              timedOut: false,
              cancelled: false,
              truncated: clipped.truncated,
              steps: steps.map((step, index) => ({
                index,
                ...(step.id ? { id: step.id } : {}),
                status: 'skipped' as const,
              })),
            },
            isError: true as const,
          };
        }
      }),
    );

    server.tool(
      'fauxnix_translate',
      'Translate a bash-style command into the equivalent PowerShell script WITHOUT executing it. Useful for learning/debugging what fauxnix does under the hood.',
      { command: z.string().describe('The bash-style command line to translate (never executed)') },
      TRANSLATE_ANNOTATIONS,
      ({ command }) => runtime.use(({ engine }) => engine.translateToolResult(command)),
    );

    server.tool(
      'fauxnix_session',
      'Show session/build status, release an idle PowerShell worker, reload the installed engine, or reset (clear shell state). Release and reload preserve session state.',
      { action: z.enum(['status', 'release', 'reload', 'reset']).default('status') },
      SESSION_ANNOTATIONS,
      async ({ action }) => {
        if (action === 'reset') {
          await runtime.reset();
          return { content: [{ type: 'text', text: 'fauxnix: session reset' }] };
        }
        const failure = action === 'reload' ? await runtime.reload()
          : action === 'release' ? await runtime.release() : undefined;
        const { engine, session } = runtime.current();
        const text = formatSessionStatus(session, engine.registeredNames().length) + '\n' + runtime.status();
        return { content: [{ type: 'text', text }], ...(failure ? { isError: true } : {}) };
      },
    );

    const transport = new StdioServerTransport();
    input.on('end', onShutdown);
    input.on('close', onShutdown);
    transport.onclose = onShutdown;
    await server.connect(transport);
  } catch (error) {
    try {
      await shutdown();
    } catch {
      /* preserve the startup error if session teardown also fails */
    }
    throw error;
  }
}
