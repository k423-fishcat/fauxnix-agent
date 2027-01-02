import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { FauxnixSession } from './executor.js';

type Engine = typeof import('./mcp-engine.js');
type Live = { engine: Engine; session: FauxnixSession; stamp: string };
const bundle = fileURLToPath(new URL('./mcp-engine.cjs', import.meta.url));

function stamp(): string {
  const stat = statSync(bundle, { throwIfNoEntry: false });
  return stat ? [stat.mtimeMs, stat.size, stat.ino].join(':') : '';
}

function loadEngine(): Engine {
  // One self-contained CommonJS module, not an unbounded series of ESM URLs.
  const require = createRequire(import.meta.url);
  const path = require.resolve(bundle);
  delete require.cache[path];
  const engine = require(path) as Engine;
  if (engine.engineApi !== 1 || typeof engine.FauxnixSession?.prototype.exec !== 'function' ||
      typeof engine.translateToolResult !== 'function' ||
      !engine.registeredNames().includes('echo') || !engine.compileCommand(':').length ||
      !engine.compileBatchSteps([{ command: 'true' }]).length) {
    throw new Error('incompatible execution engine; rebuild or reconnect');
  }
  return engine;
}

/** One owner of the generation and session for a single stdio connection. */
export class McpRuntime {
  private live?: Live;
  private tail = Promise.resolve();
  private closing = false;
  private failedStamp?: string;
  private notice?: string;
  private readonly automatic = process.env.FAUXNIX_MCP_RELOAD !== '0';

  constructor(private readonly idleMs: number, private readonly prewarm: boolean) {}

  // A batch owns its generation from compilation to the last result. A reload
  // cannot transfer a session while an earlier call is waiting for its lock.
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => {
      if (this.closing) throw new Error('fauxnix: MCP connection closed');
      return fn();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      // tsx, tests and plain tsc builds have no bundled engine.
      if (!existsSync(bundle)) {
        const engine = await import('./mcp-engine.js');
        this.live = { engine, session: new engine.FauxnixSession(this.idleMs), stamp: '' };
      }
      if (this.prewarm) await this.current().session.prewarm();
    });
  }

  current(): Live {
    if (!this.live) {
      const generation = stamp();
      const engine = loadEngine();
      this.live = { engine, session: new engine.FauxnixSession(this.idleMs), stamp: generation };
    }
    return this.live;
  }

  use<T>(fn: (live: Live) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      if (this.automatic && this.live) await this.refresh(false);
      return fn(this.current());
    });
  }

  reload(): Promise<string | undefined> {
    return this.enqueue(() => this.refresh(true));
  }

  release(): Promise<string | undefined> {
    return this.enqueue(() => this.current().session.releaseWorker());
  }

  private async refresh(explicit: boolean): Promise<string | undefined> {
    const old = this.current();
    let candidate: FauxnixSession | undefined;
    let generation: string | undefined;
    try {
      generation = stamp();
      if (generation === old.stamp) {
        this.failedStamp = this.notice = undefined;
        return;
      }
      if (!explicit && generation === this.failedStamp) return this.notice;
      if (!generation) throw new Error('execution bundle missing');
      const state = old.session.checkpoint();
      if (!state) {
        this.notice = 'reload deferred: ' + old.session.workerHold;
        return this.notice;
      }
      const engine = loadEngine();
      candidate = new engine.FauxnixSession(this.idleMs, state);
      if (old.session.powerShellPid) {
        await candidate.prewarm();
        if (!candidate.powerShellPid) throw new Error('replacement PowerShell did not start');
      }
      this.live = { engine, session: candidate, stamp: generation };
      this.failedStamp = this.notice = undefined;
    } catch (error) {
      await candidate?.dispose();
      this.failedStamp = generation;
      this.notice = 'reload failed; kept previous engine: ' + (error instanceof Error ? error.message : String(error));
      console.error('fauxnix: ' + this.notice);
      return this.notice;
    }
    await old.session.dispose();
  }

  status(): string {
    const current = this.current().stamp;
    const build = current ? new Date(Number(current.split(':')[0])).toISOString() : 'unbundled';
    const mode = this.automatic ? 'auto' : 'manual';
    const onDisk = stamp();
    const pending = onDisk === current ? 'current'
      : this.failedStamp && this.failedStamp !== onDisk ? 'update pending'
      : this.notice ?? 'update pending';
    return 'engine: ' + build + ' (' + mode + ') — ' + pending;
  }

  reset(): Promise<void> {
    return this.enqueue(async () => {
      await this.current().session.reset(false);
      if (this.automatic) await this.refresh(false);
      if (this.prewarm) await this.current().session.prewarm();
    });
  }

  async dispose(): Promise<void> {
    this.closing = true;
    await this.tail;
    await this.live?.session.dispose();
  }
}
