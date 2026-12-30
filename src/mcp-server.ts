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
// Keep the last lines visible before the client clips a long text response.
// The machine-readable streams retain their original limits.
const MCP_TEXT_LIMIT = 16_384;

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

const TOOL_DESCRIPTION = `Run Bash syntax on Windows without bash -c or pwsh -Command. Shell state persists. Use ${EXEC_TOOL_NAME} for literal argv/stdin, ${BATCH_TOOL_NAME} for planned steps. Use D:/work for quoted paths, <<'EOF' for literal heredocs and wc -c for exact bytes. Check structuredContent.exitCode and truncated.`;

const BATCH_TOOL_DESCRIPTION = 'Run up to 32 planned Bash steps in one MCP round trip. Compile all first, then run in order. cwd applies once; cd affects later steps. Time and output limits are shared. Use sed -e, not sed -f; wc -c for exact bytes.';

const EXEC_TOOL_DESCRIPTION = `Pass literal arguments (JSON, regex) or stdin to a native program. No shell or path conversion. Inherits cwd and environment, sets $?. Use ${TOOL_NAME} for pipes, redirects, builtins and .cmd/.bat.`;

const callCwd = z.string().min(1).optional().describe(
  'This call only (D:/work, /d/work or relative). Exports and $? persist.',
);
const singleOptions = {
  cwd: callCwd,
  stdout_limit_bytes: z.number().int().min(0).max(MCP_STDOUT_LIMIT).optional(),
  stderr_limit_bytes: z.number().int().min(0).max(MCP_STDERR_LIMIT).optional(),
  timeout_ms: z.number().int().min(1000).max(600_000).optional().describe('Default: 120000'),
};

async function singleCommand(
  sessionId: string,
  input: z.infer<z.ZodObject<typeof singleOptions>>,
  signal: AbortSignal,
  run: (opts: ExecOptions) => Promise<ExecResult>,
) {
  try {
    const result = await run({
      callCwd: input.cwd, timeoutMs: input.timeout_ms, signal, previewBytes: MCP_TEXT_LIMIT,
      stdoutLimit: input.stdout_limit_bytes ?? MCP_STDOUT_LIMIT,
      stderrLimit: input.stderr_limit_bytes ?? MCP_STDERR_LIMIT,
    });
    return bashToolResult(result, sessionId, Boolean(result.infrastructureError || result.spawnError));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const clipped = clipUtf8(message, input.stderr_limit_bytes ?? MCP_STDERR_LIMIT);
    return bashToolResult({
      stdout: '', stderr: clipped.text, stderrTruncated: clipped.truncated,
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

function outputInfo(r: ExecResult) {
  const globError = r.stderr.includes('(os error 123)') && r.stderr.split('\n').some(line =>
    /^rg(?:\.exe)?: /i.test(line) && /[*?]/.test(line) && line.includes('(os error 123)'));
  return {
    ...(r.stdoutTruncated && { stdoutTruncated: true }),
    ...(r.stderrTruncated && { stderrTruncated: true }),
    ...(globError && {
      hint: "Check unmatched paths. For recursive filtering use rg -g '*.ts' pattern src; add --max-depth 1 for this directory only.",
    }),
  };
}

export function batchToolResult(
  inputs: BatchStepInput[],
  batch: BatchExecResult,
  sessionId: string,
) {
  const steps = inputs.map((input, index) => {
    const result = batch.results[index];
    if (!result) return { index, ...(input.id ? { id: input.id } : {}), status: 'skipped' as const };
    const info = outputInfo(result);
    if (batch.stopReason === 'command_failed' && index === batch.results.length - 1 &&
        index + 1 < inputs.length && result.exitCode === 1 && !result.stdout && !result.stderr &&
        !result.truncated && /^\s*rg(?:\.exe)?\s/i.test(input.command)) {
      info.hint = 'rg exited 1 (usually no matches). For independent searches use stop_on_error:false.';
    }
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
      ...info,
    };
  });
  // Rebalance only the stream whose shared budget ran out, and only in text.
  const showOut = batch.results.some(r => r.stdoutTruncated) ||
    batch.results.reduce((n, r) => n + Buffer.byteLength(r.stdout), 0) > MCP_TEXT_LIMIT;
  const showErr = batch.results.some(r => r.stderrTruncated) ||
    batch.results.reduce((n, r) => n + Buffer.byteLength(r.stderr), 0) > MCP_TEXT_LIMIT;
  const text = steps
    .map((step, index) => {
      const label = '[' + String(index + 1) + '/' + String(steps.length) + (step.id ? ' ' + step.id : '') + ']';
      if (step.status === 'skipped') return label + ' skipped';
      const result = batch.results[index];
      return label + ' ' + step.status + ' (exit ' + String(result.exitCode) + ')\n' +
        formatBashText(result, showOut, showErr) + (step.hint ? '\n' + step.hint : '');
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
  r: Omit<ExecResult, 'truncated'> & { truncated?: boolean },
  showOut = true,
  showErr = true,
): string {
  const parts: string[] = [];
  function stream(name: 'stdout' | 'stderr', preview: ExecResult['stdoutPreview'], clipped?: boolean) {
    const head = preview?.head ?? r[name];
    if (head) parts.push(head.replace(/\n$/, ''));
    if (preview ? preview.tail !== undefined : clipped) {
      const tail = preview?.tail ?? '';
      const reason = clipped ? 'output truncated' : 'preview (full stream in structuredContent)';
      parts.push('[fauxnix: ' + reason + ': ' + name + ' after ' + Buffer.byteLength(head) + ' bytes' +
        (tail ? '; last ' + Buffer.byteLength(tail) + ' bytes follow' : '') + ']');
      if (tail) parts.push(tail.replace(/\n$/, ''));
    }
  }
  stream('stdout', showOut ? r.stdoutPreview : undefined, r.stdoutTruncated);
  stream('stderr', showErr ? r.stderrPreview : undefined, r.stderrTruncated);
  if (r.truncated && !r.stdoutTruncated && !r.stderrTruncated) parts.push('[fauxnix: output truncated]');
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
    ...outputInfo(r),
  };
  return {
    content: [{ type: 'text' as const, text: formatBashText(r) +
      (structuredContent.hint ? '\n' + structuredContent.hint : '') }],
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
        command: z.string(),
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
        file: z.string().min(1).describe('Name on PATH or native path.'),
        args: z.array(z.string()).optional().describe('One string per argument, no shell quoting.'),
        stdin: z.string().optional().describe('UTF-8, no added newline. Omit for immediate EOF.'),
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
              id: z.string().min(1).max(64).optional(),
              command: z.string().min(1).max(16384),
            }),
          )
          .min(1)
          .max(32),
        stop_on_error: z.boolean().optional().default(true).describe('Default true. Use false for independent searches (rg exits 1 on no match).'),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe('Default: 120000'),
        stdout_limit_bytes: z.number().int().min(0).max(MCP_STDOUT_LIMIT).optional(),
        stderr_limit_bytes: z.number().int().min(0).max(MCP_STDERR_LIMIT).optional(),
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
            previewBytes: MCP_TEXT_LIMIT,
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
      'Preview the PowerShell translation of Bash without running it.',
      { command: z.string() },
      TRANSLATE_ANNOTATIONS,
      ({ command }) => runtime.use(({ engine }) => engine.translateToolResult(command)),
    );

    server.tool(
      'fauxnix_session',
      'Show status (default), release the idle worker or reload the engine. Only reset clears shell state.',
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
