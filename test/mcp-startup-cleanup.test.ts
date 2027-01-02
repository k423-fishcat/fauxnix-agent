import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ prewarm: vi.fn(), dispose: vi.fn(), exec: vi.fn(), reset: vi.fn() }));
vi.mock('../src/executor.js', () => ({
  FauxnixSession: class {
    id = 'startup-test';
    cwd = null;
    env = {};
    prewarm = session.prewarm;
    dispose = session.dispose;
    exec = session.exec;
    reset = session.reset;
  },
}));

let input: PassThrough;
let signalListeners: Array<Array<(...args: any[]) => void>>;
const signals = ['SIGINT', 'SIGTERM'] as const;

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('FAUXNIX_TOOL_NAME', 'startup_test_shell');
  vi.stubEnv('FAUXNIX_ARG0', 'parent-name');
  vi.stubEnv('FAUXNIX_MCP_PREWARM', '1');
  session.prewarm.mockReset().mockResolvedValue(undefined);
  session.dispose.mockReset().mockResolvedValue(undefined);
  session.exec.mockReset();
  session.reset.mockReset();
  input = new PassThrough();
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  signalListeners = signals.map((signal) => process.listeners(signal));
});

afterEach(() => {
  signals.forEach((signal, index) => {
    for (const listener of process.listeners(signal)) {
      if (!signalListeners[index].includes(listener)) process.removeListener(signal, listener);
    }
  });
  input.removeAllListeners();
  input.destroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function expectListenersRemoved() {
  for (const event of ['end', 'close', 'data', 'error']) {
    expect(input.listenerCount(event), event).toBe(0);
  }
  signals.forEach((signal, index) => {
    expect(process.listeners(signal), signal).toEqual(signalListeners[index]);
  });
}

describe('MCP startup failure cleanup', () => {
  it('disposes a prewarmed host when the real SDK rejects a duplicate tool name', async () => {
    vi.stubEnv('FAUXNIX_TOOL_NAME', 'fauxnix_translate');
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const close = vi.spyOn(McpServer.prototype, 'close');
    const { startMcpServer } = await import('../src/mcp.js');

    await expect(startMcpServer()).rejects.toThrow('Tool fauxnix_translate is already registered');
    expect(session.prewarm).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expectListenersRemoved();
  });

  it.each(['none', 'dispose', 'close'] as const)(
    'cleans up a partially started transport and preserves the failure when %s cleanup fails',
    async (cleanupFailure) => {
      const failure = new Error('transport startup failed');
      const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      const originalStart = StdioServerTransport.prototype.start;
      vi.spyOn(StdioServerTransport.prototype, 'start').mockImplementationOnce(async function (this: InstanceType<typeof StdioServerTransport>) {
        await originalStart.call(this);
        expect(input.listenerCount('data')).toBeGreaterThan(0);
        throw failure;
      });
      const originalClose = McpServer.prototype.close;
      const close = vi.spyOn(McpServer.prototype, 'close');
      if (cleanupFailure === 'dispose') session.dispose.mockRejectedValueOnce(new Error('dispose failed'));
      if (cleanupFailure === 'close') {
        close.mockImplementationOnce(async function (this: InstanceType<typeof McpServer>) {
          await originalClose.call(this);
          throw new Error('close failed');
        });
      }
      const { startMcpServer } = await import('../src/mcp.js');

      await expect(startMcpServer()).rejects.toBe(failure);
      expect(session.dispose).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expectListenersRemoved();
    },
  );

  it('cleans up when prewarming rejects before the transport is created', async () => {
    const failure = new Error('prewarm failed');
    session.prewarm.mockRejectedValueOnce(failure);
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const close = vi.spyOn(McpServer.prototype, 'close');
    const { startMcpServer } = await import('../src/mcp.js');

    await expect(startMcpServer()).rejects.toBe(failure);
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expectListenersRemoved();
  });

  it('keeps a successfully connected server alive until shutdown, then removes listeners', async () => {
    vi.stubEnv('FAUXNIX_MCP_PREWARM', undefined);
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const close = vi.spyOn(McpServer.prototype, 'close');
    const { startMcpServer } = await import('../src/mcp.js');

    await startMcpServer();
    expect(session.prewarm).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(input.listenerCount('data')).toBeGreaterThan(0);
    input.emit('close');
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(session.dispose).toHaveBeenCalledOnce();
    expectListenersRemoved();
  });

  it('aborts the active command and drops queued work on stdin EOF', async () => {
    const { McpRuntime } = await import('../src/mcp-runtime.js');
    const { startMcpServer } = await import('../src/mcp.js');
    const use = vi.spyOn(McpRuntime.prototype, 'use');
    const reset = vi.spyOn(McpRuntime.prototype, 'reset');
    session.exec.mockImplementationOnce((_file, _args, _stdin, { signal }) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve({
        stdout: '', stderr: '', cancelled: true, exitCode: 130, timedOut: false, truncated: false,
      }), { once: true })));

    await startMcpServer();
    const call = (id: number, name: string, args: Record<string, string>) =>
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    call(1, 'exec', { file: 'running' });
    await vi.waitFor(() => expect(session.exec).toHaveBeenCalledOnce());
    call(2, 'exec', { file: 'queued' });
    call(3, 'fauxnix_session', { action: 'reset' });
    await vi.waitFor(() => {
      expect(use).toHaveBeenCalledTimes(2);
      expect(reset).toHaveBeenCalledOnce();
    });
    input.end();
    await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
    expect(session.exec.mock.calls[0][3].signal.aborted).toBe(true);
    expect(session.exec).toHaveBeenCalledOnce();
    expect(session.reset).not.toHaveBeenCalled();
    expectListenersRemoved();
  });

  it('disposes when SIGTERM arrives during the cold-start prewarm (#256)', async () => {
    let finishPrewarm!: () => void;
    session.prewarm.mockReturnValueOnce(new Promise<void>((resolve) => { finishPrewarm = resolve; }));
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const close = vi.spyOn(McpServer.prototype, 'close');
    const tool = vi.spyOn(McpServer.prototype, 'tool');
    const { startMcpServer } = await import('../src/mcp.js');

    const started = startMcpServer();
    await vi.waitFor(() => expect(session.prewarm).toHaveBeenCalledOnce());
    const ours = process.listeners('SIGTERM').filter((l) => !signalListeners[1].includes(l));
    expect(ours).toHaveLength(1);
    ours[0]('SIGTERM');
    finishPrewarm();
    await started;
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(tool).not.toHaveBeenCalled();
    expect(input.listenerCount('data')).toBe(0);
    expectListenersRemoved();
  });
});
