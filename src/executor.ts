import { randomBytes, randomUUID } from 'node:crypto';
import {
  promises as fs,
  readFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  openSync,
  closeSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Redirect } from './ast.js';
import { SegmentPlan, normalizeLiteralPath, wrapScript } from './translator.js';
import { clipUtf8, decodeOutput, resolveNativePref } from './encoding.js';
import { OutputCapture, type OutputPreview } from './utf8.js';
import { normalizeStderr } from './errors.js';
import { execNative } from './native-exec.js';
import {
  DEFAULT_STDERR_LIMIT,
  DEFAULT_STDOUT_LIMIT,
  HostStreamMode,
  PowerShellHost,
} from './ps-host.js';
import { PowerShellSelection, resolvePowerShell } from './powershell.js';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /** True when caller-visible stdout crossed its byte budget. */
  stdoutTruncated?: boolean;
  /** True when caller-visible stderr crossed its byte budget. */
  stderrTruncated?: boolean;
  /** For MCP text only; never mixed into raw stdout/stderr or redirected files. */
  stdoutPreview?: OutputPreview;
  stderrPreview?: OutputPreview;
  infrastructureError?: boolean;
  spawnError?: 'ENOENT' | 'START';
}

export interface ExecOptions {
  timeoutMs?: number;
  /** Initial directory for runPlans; subsequent changes persist. */
  cwd?: string;
  /** Scope directory changes to this entire MCP call, including all batch steps. */
  callCwd?: string;
  signal?: AbortSignal;
  stdoutLimit?: number;
  stderrLimit?: number;
  /** Retain bounded first/last excerpts for the MCP text view. */
  previewBytes?: number;
}

export type BatchStopReason =
  | 'completed'
  | 'command_failed'
  | 'timed_out'
  | 'cancelled'
  | 'infrastructure';

export interface BatchExecOptions extends ExecOptions {
  stopOnError?: boolean;
}

export interface BatchExecResult {
  results: ExecResult[];
  stopReason: BatchStopReason;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const MAX_HOST_CAPTURE_LIMIT = 0x7fffffff;
const UTF8_BOUNDARY_SUFFIX = 4;
const MAX_CALLER_OUTPUT_LIMIT = MAX_HOST_CAPTURE_LIMIT - UTF8_BOUNDARY_SUFFIX;

function validateOutputLimit(name: 'stdoutLimit' | 'stderrLimit', value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CALLER_OUTPUT_LIMIT) {
    throw new RangeError(
      'fauxnix: ' + name + ' must be an integer from 0 to ' + MAX_CALLER_OUTPUT_LIMIT,
    );
  }
  return value;
}

/**
 * Retain one complete codepoint beyond the logical caller budget so Node can
 * detect truncation and clip at a UTF-8 boundary. The host itself stays
 * bounded even when the caller has no remaining budget.
 */
function rawHostCaptureLimit(logicalBytes: number): number {
  if (!Number.isFinite(logicalBytes)) {
    return logicalBytes === Number.POSITIVE_INFINITY ? MAX_HOST_CAPTURE_LIMIT : 0;
  }
  const bytes = Math.max(0, Math.floor(logicalBytes));
  return Math.min(MAX_HOST_CAPTURE_LIMIT, bytes + UTF8_BOUNDARY_SUFFIX);
}

function hasEnvKey(env: NodeJS.ProcessEnv, name: string): boolean {
  const normalized = name.toUpperCase();
  return Object.keys(env).some((key) => key.toUpperCase() === normalized);
}

/** Resolve /dev/null and POSIX-ish literal targets to real Windows paths. */
function winTarget(target: string): string {
  const p = normalizeLiteralPath(target);
  if (p === '$env:TEMP') return os.tmpdir();
  if (p.startsWith('$env:TEMP\\')) return path.join(os.tmpdir(), p.slice('$env:TEMP\\'.length));
  return p;
}

/** Windows NUL device — `NUL`, `\\.\NUL`, and `cwd\NUL` after path.resolve. */
function isNulPath(p: string): boolean {
  const base = p.split(/[/\\]/).pop() ?? p;
  return /^NUL$/i.test(base);
}

interface SegmentRedirects {
  stdinFile: string | null;
  stdoutFile: string | null;
  appendStdout: boolean;
  stderrFile: string | null;
  appendStderr: boolean;
}

/**
 * Where a fd points after left-to-right redirects.
 * `2>&1` copies stdout's dest at that moment; a later `>/dev/null` must
 * not drag stderr along (bash fd dup). `caller.fd` is the original
 * caller stream (1=stdout, 2=stderr).
 */
type FdDest = { kind: 'caller'; fd: 1 | 2 } | { kind: 'nul' } | { kind: 'file'; path: string };

function applyRedirectDest(
  op: Redirect['op'],
  target: string | undefined,
  stdout: FdDest,
  stderr: FdDest,
): { stdout: FdDest; stderr: FdDest } {
  if (op === '2>&1') return { stdout, stderr: stdout };
  if (op === '1>&2') return { stdout: stderr, stderr };
  if (op === '<' || target === undefined) return { stdout, stderr };
  const dest: FdDest = isNulPath(target) ? { kind: 'nul' } : { kind: 'file', path: target };
  if (op === '>' || op === '>>') return { stdout: dest, stderr };
  if (op === '2>' || op === '2>>') return { stdout, stderr: dest };
  if (op === '&>' || op === '&>>') return { stdout: dest, stderr: dest };
  return { stdout, stderr };
}

/** Last-stage output fds only — captured stdout/stderr apply. */
function lastStageOutputDests(
  redirects: Redirect[],
  resolveTarget: (t: string) => string,
): { stdout: FdDest; stderr: FdDest } {
  let stdout: FdDest = { kind: 'caller', fd: 1 };
  let stderr: FdDest = { kind: 'caller', fd: 2 };
  for (const r of redirects) {
    const target =
      r.op === '2>&1' || r.op === '1>&2' || r.op === '<'
        ? undefined
        : resolveTarget(winTarget(r.target));
    ({ stdout, stderr } = applyRedirectDest(r.op, target, stdout, stderr));
  }
  return { stdout, stderr };
}

function emitToPrepDest(
  dest: FdDest,
  msg: string,
  fds: Map<string, number>,
  caller: { stdout: (s: string) => void; stderr: (s: string) => void },
): void {
  if (dest.kind === 'nul') return;
  if (dest.kind === 'file') {
    try {
      writeToPrepFd(fds, dest.path, msg);
      return;
    } catch {
      caller.stderr(msg);
      return;
    }
  }
  if (dest.fd === 1) caller.stdout(msg);
  else caller.stderr(msg);
}

function writeAllSync(fd: number, data: Buffer): void {
  let off = 0;
  while (off < data.length) {
    const n = writeSync(fd, data, off, data.length - off);
    if (n <= 0) throw new Error('fauxnix: short write to redirect');
    off += n;
  }
}

function writeToPrepFd(fds: Map<string, number>, file: string, data: string): void {
  const fd = fds.get(file);
  if (fd === undefined) throw new Error('fauxnix: redirect fd missing for ' + file);
  writeAllSync(fd, Buffer.from(data, 'utf8'));
}

function closePrepFds(fds: Map<string, number>): void {
  for (const fd of fds.values()) {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  fds.clear();
}

function prepareRedirectFile(file: string, append: boolean, fds: Map<string, number>): string | null {
  try {
    const prev = fds.get(file);
    if (prev !== undefined) {
      closeSync(prev);
      fds.delete(file);
    }
    fds.set(file, openSync(file, append ? 'a' : 'w'));
    return null;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return file + ': No such file or directory';
    if (err.code === 'EACCES' || err.code === 'EPERM') return file + ': Permission denied';
    if (err.code === 'EISDIR') return file + ': Is a directory';
    return file + ': cannot create: ' + err.message;
  }
}

function planRedirects(redirects: Redirect[]): SegmentRedirects {
  const r: SegmentRedirects = {
    stdinFile: null,
    stdoutFile: null,
    appendStdout: false,
    stderrFile: null,
    appendStderr: false,
  };
  for (const red of redirects) {
    const target = winTarget(red.target);
    switch (red.op) {
      case '<':
        r.stdinFile = isNulPath(target) ? null : target;
        break;
      case '>':
      case '&>':
        if (isNulPath(target)) {
          r.stdoutFile = null;
          if (red.op === '&>') r.stderrFile = null;
        } else {
          r.stdoutFile = target;
          r.appendStdout = false;
          if (red.op === '&>') r.stderrFile = target;
        }
        break;
      case '>>':
      case '&>>':
        if (isNulPath(target)) {
          r.stdoutFile = null;
          if (red.op === '&>>') r.stderrFile = null;
        } else {
          r.stdoutFile = target;
          r.appendStdout = true;
          if (red.op === '&>>') {
            r.stderrFile = target;
            r.appendStderr = true;
          }
        }
        break;
      case '2>':
        if (isNulPath(target)) {
          // stderr only — must not undo a prior >/dev/null
          r.stderrFile = null;
        } else {
          r.stderrFile = target;
          r.appendStderr = false;
        }
        break;
      case '2>>':
        if (isNulPath(target)) {
          r.stderrFile = null;
        } else {
          r.stderrFile = target;
          r.appendStderr = true;
        }
        break;
      default:
        break;
    }
  }
  return r;
}

/** Session persists cwd and env across segments, like a real shell. */
/** `fauxnix-<owner pid>-<24 hex>`: the per-session private state directory. */
const STATE_DIR_RE = /^fauxnix-(\d+)-[0-9a-f]{24}$/;
const STALE_MIN_AGE_MS = 60_000;

/**
 * Sessions whose private state directory currently exists. That directory
 * holds the cwd and the full environment snapshot (often API tokens), so it
 * is removed on dispose and, best effort, when the process exits (#256).
 */
const liveSessions = new Set<FauxnixSession>();

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: exists but belongs to someone else — treat as alive.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

let staleSweepDone = false;

/**
 * Remove state directories left behind by fauxnix processes that died without
 * cleaning up (SIGKILL, TerminateProcess, power loss). Only directories whose
 * name matches the exact pattern, whose owner PID is gone, and which are older
 * than a minute are touched; symlinks are never followed. Best effort, once
 * per process.
 */
export function sweepStaleStateDirs(root = os.tmpdir(), now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    const m = STATE_DIR_RE.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    const dir = path.join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || now - st.mtimeMs < STALE_MIN_AGE_MS) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      // not ours, already gone, or still locked: leave it
    }
  }
  return removed;
}

/**
 * Synchronously terminate every live session's host and remove its state
 * directory. For process-exit paths, where async dispose cannot run.
 */
export function cleanupSessionStateSync(): void {
  for (const session of [...liveSessions]) session.releaseStateSync();
}

let exitCleanupInstalled = false;

/**
 * For short-lived entrypoints (CLI, bash facade): remove session state on
 * normal exit and on SIGINT/SIGTERM/SIGHUP. After cleaning up, the process
 * exits with the conventional 128+signal status unless some other listener
 * is also registered for that signal (then that listener decides). Idempotent.
 */
export function installSessionExitCleanup(): void {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once('exit', cleanupSessionStateSync);
  const signals: [NodeJS.Signals, number][] = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ];
  for (const [signal, code] of signals) {
    process.once(signal, () => {
      cleanupSessionStateSync();
      if (process.listenerCount(signal) === 0) process.exit(code);
    });
  }
}

export interface SessionCheckpoint {
  id: string;
  cwd: string | null;
  env: Record<string, string>;
  hasEnvSnapshot: boolean;
  prevExit: number | null;
}

export class FauxnixSession {
  id: string;
  cwd: string | null = null;
  env: Record<string, string> = {};
  /** Exit code of the previous segment — powers bash's `$?`. */
  prevExit: number | null = null;
  /** Per-session private directory holding every state/spool file (#256). */
  private stateDir!: string;
  private stateDirCreated = false;
  private cwdFile!: string;
  private envFile!: string;
  private hostFile!: string;
  private host: PowerShellHost | null = null;
  private lifecycleLock: Promise<unknown> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;
  private checkpointLoaded = true;
  /** True once `env` was loaded from the host's complete environment snapshot. */
  private hasEnvSnapshot = false;
  private readonly powerShell: PowerShellSelection;

  constructor(readonly idleMs = 0, checkpoint?: SessionCheckpoint) {
    this.id = checkpoint?.id ?? randomUUID().slice(0, 8);
    this.powerShell = resolvePowerShell();
    this.bindFiles(this.id);
    if (checkpoint) {
      this.cwd = checkpoint.cwd;
      this.env = { ...checkpoint.env };
      this.prevExit = checkpoint.prevExit;
      this.hasEnvSnapshot = checkpoint.hasEnvSnapshot;
    }
  }

  private bindFiles(id: string): void {
    this.id = id;
    // `id` is a short display handle; the directory name carries 96 bits of
    // CSPRNG randomness and is created exclusively (mkdir fails if it exists).
    // The owner PID lets a later process sweep directories orphaned by a crash.
    this.stateDir = path.join(
      os.tmpdir(),
      'fauxnix-' + process.pid + '-' + randomBytes(12).toString('hex'),
    );
    this.stateDirCreated = false;
    this.cwdFile = path.join(this.stateDir, 'cwd.txt');
    this.envFile = path.join(this.stateDir, 'env.json');
    this.hostFile = path.join(this.stateDir, 'host.ps1');
  }

  /** Paths of this session's private state (diagnostics and tests). */
  get statePaths(): { dir: string; cwd: string; env: string; host: string } {
    return { dir: this.stateDir, cwd: this.cwdFile, env: this.envFile, host: this.hostFile };
  }

  /** Lazily create the private state directory (owner-only where POSIX modes apply). */
  private ensureStateDir(): void {
    if (this.stateDirCreated) return;
    if (!staleSweepDone) {
      staleSweepDone = true;
      sweepStaleStateDirs();
    }
    mkdirSync(this.stateDir, { mode: 0o700 });
    this.stateDirCreated = true;
    liveSessions.add(this);
  }

  /**
   * Synchronous, best-effort release for process-exit paths: terminate the
   * host first (on Windows its open spool/checkpoint handles would make the
   * delete fail), then remove the directory with retries. The session stays
   * usable: the next run recreates a directory and a host.
   */
  releaseStateSync(): void {
    this.cancelIdle();
    if (this.host) {
      this.host.killSync();
      this.host = null;
    }
    if (this.stateDirCreated) {
      try {
        rmSync(this.stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // still locked (e.g. by an orphaned native grandchild); the host's own
        // EOF cleanup or the next process's stale sweep will retry
      }
      this.stateDirCreated = false;
    }
    liveSessions.delete(this);
  }

  get powerShellPid(): number | undefined {
    return this.host?.pid;
  }

  get workerHold(): string | undefined {
    if (!this.checkpointLoaded) return 'incomplete checkpoint';
    if (this.host?.pid && !this.host.canIdle) {
      return this.env.FAUXNIX_BG_JOBS ? 'uncollected background jobs' : 'live shell state or pending checkpoint';
    }
    return undefined;
  }

  /** Called between serialized MCP requests. Never copy live shell functions or jobs. */
  checkpoint(): SessionCheckpoint | undefined {
    if (this.workerHold) return undefined;
    return {
      id: this.id, cwd: this.cwd, env: { ...this.env },
      prevExit: this.prevExit, hasEnvSnapshot: this.hasEnvSnapshot,
    };
  }

  private cancelIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** Release only this session's safe-to-recreate worker, never the stdio owner. */
  releaseWorker(): Promise<string | undefined> {
    return this.enqueue(() => this.releaseWorkerUnlocked());
  }

  private async releaseWorkerUnlocked(): Promise<string | undefined> {
    if (this.workerHold) return this.workerHold;
    this.cancelIdle();
    await this.host?.stop(true);
    this.host = null;
  }

  private async inDirectory<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const cwd = path.resolve(this.cwd ?? process.cwd(), process.platform === 'win32' ? winTarget(dir) : dir);
    try {
      if (!(await fs.stat(cwd)).isDirectory()) throw new Error('fauxnix: not a directory: ' + cwd);
    } catch (error) {
      this.prevExit = 2;
      throw error;
    }
    const previous = this.cwd;
    const oldpwd = this.env.FAUXNIX_OLDPWD;
    const stack = this.env.FAUXNIX_DIRSTACK;
    this.cwd = cwd;
    try {
      return await fn();
    } finally {
      this.cwd = previous;
      if (oldpwd === undefined) delete this.env.FAUXNIX_OLDPWD;
      else this.env.FAUXNIX_OLDPWD = oldpwd;
      if (stack === undefined) delete this.env.FAUXNIX_DIRSTACK;
      else this.env.FAUXNIX_DIRSTACK = stack;
    }
  }

  private withLock<T>(fn: () => Promise<T>, callCwd?: string): Promise<T> {
    return this.enqueue(async () => {
      this.cancelIdle();
      try {
        return await (callCwd === undefined ? fn() : this.inDirectory(callCwd, fn));
      } finally {
        if (this.idleMs > 0 && this.host?.pid && !this.workerHold) {
          const timer = setTimeout(() => {
            void this.enqueue(async () => {
              if (timer === this.idleTimer) await this.releaseWorkerUnlocked();
            });
          }, this.idleMs);
          this.idleTimer = timer.unref();
        }
      }
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const done = this.lifecycleLock.then(fn, fn);
    this.lifecycleLock = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  private syncFromDisk(): void {
    let cwdLoaded = false;
    this.checkpointLoaded = false;
    try {
      if (existsSync(this.cwdFile)) {
        const c = readFileSync(this.cwdFile, 'utf8').trim();
        if (c) {
          this.cwd = c;
          cwdLoaded = true;
        }
      }
    } catch {
      /* ignore */
    }
    try {
      if (existsSync(this.envFile)) {
        const raw = readFileSync(this.envFile, 'utf8');
        if (raw.trim()) {
          this.env = JSON.parse(raw) as Record<string, string>;
          this.hasEnvSnapshot = true;
          this.checkpointLoaded = cwdLoaded;
        }
      }
    } catch {
      /* ignore */
    }
  }

  private ensureHost(): PowerShellHost {
    if (!this.host) {
      this.ensureStateDir();
      this.host = new PowerShellHost(this.hostFile, () => this.childEnv(), this.powerShell);
    }
    return this.host;
  }

  /** Boot the selected PowerShell now so the first run() is not a cold start. */
  prewarm(): Promise<void> {
    return this.withLock(async () => {
      await this.ensureHost().ready();
    });
  }

  dispose(): Promise<void> {
    return this.withLock(() => this.disposeUnlocked());
  }

  /** Clear the session, optionally starting a fresh worker immediately. */
  reset(prewarm = true): Promise<void> {
    return this.withLock(async () => {
      await this.disposeUnlocked();
      if (prewarm) await this.ensureHost().ready();
    });
  }

  private async disposeUnlocked(): Promise<void> {
    if (this.host) {
      await this.host.stop();
      this.host = null;
    }
    this.cwd = null;
    this.env = {};
    this.hasEnvSnapshot = false;
    this.checkpointLoaded = true;
    this.prevExit = null;
    if (this.stateDirCreated) {
      await fs
        .rm(this.stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        .catch(() => undefined);
      this.stateDirCreated = false;
    }
    liveSessions.delete(this);
    this.bindFiles(randomUUID().slice(0, 8));
  }

  /** env for the child powershell process. */
  private sessionEnv(): NodeJS.ProcessEnv {
    // Before the first completed request, `env` contains optional caller
    // overrides and is layered over the process baseline. Afterwards it is a
    // complete snapshot written by the resident host. Restore that snapshot
    // verbatim on transparent host restarts: merging it with process.env would
    // resurrect inherited variables that the shell successfully unset.
    const env: NodeJS.ProcessEnv = this.hasEnvSnapshot ? { ...this.env } : { ...process.env };
    if (!this.hasEnvSnapshot) {
      for (const [k, v] of Object.entries(this.env)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    // The MCP SDK's safe Windows stdio environment omits PATHEXT. Without it,
    // PowerShell cannot resolve extensionless native commands such as `node`.
    // Windows environment names are case-insensitive, so preserve any explicit
    // spelling/value supplied by the caller and only restore the OS default
    // when no variant is present at all.
    if (process.platform === 'win32' && !hasEnvKey(env, 'PATHEXT')) {
      env.PATHEXT = DEFAULT_WINDOWS_PATHEXT;
    }
    return env;
  }

  childEnv(cwdOverride?: string, stdinFile?: string | null): NodeJS.ProcessEnv {
    const env = this.sessionEnv();
    env.FAUXNIX_CWD_FILE = this.cwdFile;
    env.FAUXNIX_ENV_FILE = this.envFile;
    if (stdinFile) env.FAUXNIX_STDIN_FILE = stdinFile;
    else delete env.FAUXNIX_STDIN_FILE;
    if (this.prevExit !== null) env.FAUXNIX_PREV_EXIT = String(this.prevExit);
    else delete env.FAUXNIX_PREV_EXIT;
    const cwd = cwdOverride ?? this.cwd;
    if (cwd) env.FAUXNIX_CWD = cwd;
    else delete env.FAUXNIX_CWD;
    return env;
  }

  exec(file: string, args: string[], stdin: string | undefined, opts: ExecOptions = {}): Promise<ExecResult> {
    return this.withLock(async () => {
      const env = this.sessionEnv();
      // Checkpoints from a warm worker include its private transport paths.
      delete env.FAUXNIX_ARG0;
      delete env.FAUXNIX_CWD_FILE;
      delete env.FAUXNIX_ENV_FILE;
      const result = await execNative(file, args, stdin, {
        cwd: opts.cwd ?? this.cwd ?? process.cwd(), env, signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        stdoutLimit: validateOutputLimit('stdoutLimit', opts.stdoutLimit ?? DEFAULT_STDOUT_LIMIT),
        stderrLimit: validateOutputLimit('stderrLimit', opts.stderrLimit ?? DEFAULT_STDERR_LIMIT),
        previewBytes: opts.previewBytes,
      });
      this.prevExit = result.exitCode;
      return result;
    }, opts.callCwd);
  }

  run(plans: SegmentPlan[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.withLock(
      () => runPlans(plans, this, opts, () => this.syncFromDisk(), () => this.ensureHost()),
      opts.callCwd,
    );
  }

  /**
   * Execute precompiled steps atomically in one session turn. Each step keeps
   * its own result, while timeout and caller-output budgets cover the complete
   * batch. No run/reset/dispose request can interleave between steps.
   */
  runBatch(planGroups: SegmentPlan[][], opts: BatchExecOptions = {}): Promise<BatchExecResult> {
    return this.withLock(async () => {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      let stdoutRemaining = validateOutputLimit(
        'stdoutLimit',
        opts.stdoutLimit ?? DEFAULT_STDOUT_LIMIT,
      );
      let stderrRemaining = validateOutputLimit(
        'stderrLimit',
        opts.stderrLimit ?? DEFAULT_STDERR_LIMIT,
      );
      const results: ExecResult[] = [];
      const shares = opts.previewBytes && planGroups.length ? {
        stdout: Math.floor(Math.min(opts.previewBytes, stdoutRemaining) / planGroups.length),
        stderr: Math.floor(Math.min(opts.previewBytes, stderrRemaining) / planGroups.length),
      } : undefined;
      let stopReason: BatchStopReason = 'completed';

      for (const plans of planGroups) {
        let result: ExecResult;
        try {
          result = await runPlans(
            plans,
            this,
            {
              ...opts,
              timeoutMs: Math.max(0, deadline - Date.now()),
              stdoutLimit: stdoutRemaining,
              stderrLimit: stderrRemaining,
            },
            () => this.syncFromDisk(),
            () => this.ensureHost(),
            shares,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const clipped = clipUtf8(message, stderrRemaining);
          result = {
            stdout: '', stderr: clipped.text, exitCode: 1,
            timedOut: false, cancelled: false, truncated: clipped.truncated,
            infrastructureError: true,
          };
        }
        results.push(result);

        stdoutRemaining = Math.max(
          0,
          stdoutRemaining - Buffer.byteLength(result.stdout, 'utf8'),
        );
        stderrRemaining = Math.max(
          0,
          stderrRemaining - Buffer.byteLength(result.stderr, 'utf8'),
        );
        if (result.stdoutTruncated) stdoutRemaining = 0;
        if (result.stderrTruncated) stderrRemaining = 0;

        if (result.cancelled) {
          stopReason = 'cancelled';
          break;
        }
        if (result.timedOut) {
          stopReason = 'timed_out';
          break;
        }
        if (result.spawnError || result.infrastructureError) {
          stopReason = 'infrastructure';
          break;
        }
        if ((opts.stopOnError ?? true) && result.exitCode !== 0) {
          stopReason = 'command_failed';
          break;
        }
      }

      return { results, stopReason };
    }, opts.callCwd);
  }
}

async function runPlans(
  plans: SegmentPlan[],
  session: FauxnixSession,
  opts: ExecOptions,
  afterSegment: () => void,
  ensureHost: () => PowerShellHost,
  shares?: { stdout: number; stderr: number },
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const stdoutLimit = validateOutputLimit(
    'stdoutLimit',
    opts.stdoutLimit ?? DEFAULT_STDOUT_LIMIT,
  );
  const stderrLimit = validateOutputLimit(
    'stderrLimit',
    opts.stderrLimit ?? DEFAULT_STDERR_LIMIT,
  );
  const timeoutMessage =
    '\nbash: command timed out after ' + Math.round(timeoutMs / 1000) + 's';
  const out = new OutputCapture(stdoutLimit, shares?.stdout ?? Math.min(opts.previewBytes ?? 0, stdoutLimit));
  const err = new OutputCapture(stderrLimit, shares?.stderr ?? Math.min(opts.previewBytes ?? 0, stderrLimit));
  let exitCode = 0;
  let timedOut = false;
  let cancelled = false;
  let truncated = false;
  let spawnError: ExecResult['spawnError'];
  let infrastructureError = false;
  const stream = (fd: 1 | 2) => fd === 1 ? out : err;
  const appendCaller = (fd: 1 | 2, data: string) => stream(fd).append(data);
  const closeCallerDest = (dest: FdDest): void => {
    if (dest.kind === 'caller') stream(dest.fd).truncate();
  };
  const hostStream = (dest: FdDest): { mode: HostStreamMode; limit: number } => {
    if (dest.kind === 'file') return { mode: 'spool', limit: 0 };
    if (dest.kind === 'nul') return { mode: 'discard', limit: 0 };
    const output = stream(dest.fd);
    if (output.previewBytes) {
      // Each half must cover the remaining raw prefix or the preview suffix,
      // even if UTF-8 boundaries cost a few bytes on either side of the gap.
      const half = Math.max(output.remaining, output.previewBytes);
      return { mode: 'head_tail', limit: Math.min(MAX_HOST_CAPTURE_LIMIT, 2 * half + 16) };
    }
    if (output.truncated) return { mode: 'discard', limit: 0 };
    return { mode: 'capture', limit: rawHostCaptureLimit(output.remaining) };
  };
  // bash list semantics: `a && b ; c` runs c regardless of a; `a && b && c`
  // skips b AND c when a fails. chainOk models the value of the current
  // &&/|| chain; `;` segments always run and restart the chain.
  let chainOk = true;
  // Redirect targets are relative to the *current* session cwd, not this
  // Node process. Re-read after every segment so `cd src && echo x > out.txt`
  // writes under src (same as two separate session calls). A one-shot
  // capture of the entry cwd would land the file in the old directory.
  let currentDir = opts.cwd ?? session.cwd ?? process.cwd();
  const resolveTarget = (t: string): string =>
    path.isAbsolute(t) || /^[A-Za-z]:[\\/]/.test(t) ? t : path.resolve(currentDir, t);

  for (const plan of plans) {
    if (plan.op === '&&' && !chainOk) continue;
    if (plan.op === '||' && chainOk) continue;
    if (opts.signal?.aborted) {
      cancelled = true;
      exitCode = 130;
      session.prevExit = exitCode;
      break;
    }
    if (Date.now() >= deadline) {
      appendCaller(2, timeoutMessage);
      exitCode = 124;
      timedOut = true;
      session.prevExit = exitCode;
      break;
    }

    if (plan.preview) {
      const output = await plan.preview(currentDir, () => opts.signal?.aborted === true || Date.now() >= deadline);
      if (opts.signal?.aborted || Date.now() >= deadline) {
        cancelled = opts.signal?.aborted === true;
        timedOut = !cancelled;
        if (timedOut) appendCaller(2, timeoutMessage);
        exitCode = session.prevExit = cancelled ? 130 : 124;
        break;
      }
      if (output !== undefined) {
        appendCaller(1, output);
        session.cwd = currentDir;
        exitCode = session.prevExit = 0;
        chainOk = true;
        continue;
      }
    }

    // Resolve scripts before opening (and possibly truncating) redirect targets.
    let body: string;
    try {
      body = plan.bodyForCwd ? plan.bodyForCwd(currentDir) : plan.body;
    } catch (error) {
      appendCaller(2, (error instanceof Error ? error.message : String(error)) + '\n');
      exitCode = session.prevExit = 2;
      chainOk = false;
      continue;
    }
    const red = planRedirects(plan.outputRedirects);
    const inRed = planRedirects(plan.stdinRedirects);
    red.stdinFile = inRed.stdinFile;
    red.stdinFile = red.stdinFile ? resolveTarget(red.stdinFile) : null;
    red.stdoutFile = red.stdoutFile ? resolveTarget(red.stdoutFile) : null;
    red.stderrFile = red.stderrFile ? resolveTarget(red.stderrFile) : null;

    // bash applies redirects left-to-right *before* the command runs.
    // Walk the parsed list in source order so a failing earlier redirect
    // (e.g. `2>nosuch/err >important.txt`) does not truncate a later file,
    // and a failing redirected `cd` cannot change cwd. Setup errors after
    // an earlier `2>file` go to that file, not the caller (bash already
    // applied the stderr redirect).
    const prepFds = new Map<string, number>();
    try {
    let redirectPrepFailed = false;
    // Snapshot fd destinations as we walk. `2>&1` copies stdout *at that
    // moment*; a later `>file` must not drag stderr along (bash fd dup).
    let prepStdout: FdDest = { kind: 'caller', fd: 1 };
    let prepStderr: FdDest = { kind: 'caller', fd: 2 };
    const emitPrepError = (msg: string) =>
      emitToPrepDest(prepStderr, msg, prepFds, {
        stdout: (s) => {
          appendCaller(1, s);
        },
        stderr: (s) => {
          appendCaller(2, s);
        },
      });
    for (const r of plan.redirects) {
      // Heredocs are translator-owned (the body is piped into its stage);
      // the delimiter is not a file to open.
      if (r.op === '<<') continue;
      if (r.op === '2>&1' || r.op === '1>&2') {
        ({ stdout: prepStdout, stderr: prepStderr } = applyRedirectDest(
          r.op,
          undefined,
          prepStdout,
          prepStderr,
        ));
        continue;
      }
      const target = resolveTarget(winTarget(r.target));
      // On Windows even openSync("file/", "w") can truncate "file".
      if (/[\\/]$/.test(r.target)) {
        const info = await fs.stat(target).catch(() => undefined);
        const reason = !info ? 'No such file or directory' : info.isDirectory() ? 'Is a directory' : 'Not a directory';
        emitPrepError('bash: ' + r.target + ': ' + reason + '\n');
        redirectPrepFailed = true;
        break;
      }
      if (r.op === '<') {
        if (isNulPath(target)) continue;
        if (!existsSync(target)) {
          emitPrepError('bash: ' + target + ': No such file or directory\n');
          redirectPrepFailed = true;
          break;
        }
        continue;
      }
      if (!isNulPath(target)) {
        const append = r.op === '>>' || r.op === '2>>' || r.op === '&>>';
        const fail = prepareRedirectFile(target, append, prepFds);
        if (fail) {
          emitPrepError('bash: ' + fail + '\n');
          redirectPrepFailed = true;
          break;
        }
      }
      ({ stdout: prepStdout, stderr: prepStderr } = applyRedirectDest(
        r.op,
        target,
        prepStdout,
        prepStderr,
      ));
    }
    if (redirectPrepFailed) {
      exitCode = 1;
      session.prevExit = exitCode;
      chainOk = false;
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (opts.signal?.aborted) {
      cancelled = true;
      exitCode = 130;
      session.prevExit = exitCode;
      break;
    }
    if (remainingMs <= 0) {
      appendCaller(2, timeoutMessage);
      exitCode = 124;
      timedOut = true;
      session.prevExit = exitCode;
      break;
    }

    const encoded = wrapScript(body, { mode: 'host' });
    // Last-stage fds last-win independently. `2>&1 >/dev/null` snapshots
    // stderr onto the caller's stdout before stdout is pointed at NUL, so
    // captured stderr is still returned; `>/dev/null 2>&1` points both at NUL.
    const applyDests = lastStageOutputDests(plan.outputRedirects, resolveTarget);
    // Each source stream is bounded according to its final destination.
    // A file keeps the complete stream, /dev/null retains nothing, and a
    // caller stream receives only the budget left by earlier list segments.
    const hostStdout = hostStream(applyDests.stdout);
    const hostStderr = hostStream(applyDests.stderr);
    const inv = await ensureHost().invoke(
      encoded,
      {
        FAUXNIX_CWD: currentDir,
        // Reapply the session's directory history after a scoped call, even
        // when the same PowerShell process is still warm.
        FAUXNIX_OLDPWD: session.env.FAUXNIX_OLDPWD ?? '',
        FAUXNIX_DIRSTACK: session.env.FAUXNIX_DIRSTACK ?? '',
        FAUXNIX_PREV_EXIT: session.prevExit === null ? '' : String(session.prevExit),
        FAUXNIX_STDIN_FILE: red.stdinFile || '',
      },
      remainingMs,
      opts.signal,
      {
        stdoutLimit: hostStdout.limit,
        stderrLimit: hostStderr.limit,
        stdoutMode: hostStdout.mode,
        stderrMode: hostStderr.mode,
      },
    );

    if (inv.infrastructureError) {
      appendCaller(2, inv.stderr.toString('utf8'));
      exitCode = inv.exitCode;
      session.prevExit = exitCode;
      infrastructureError = true;
      break;
    }

    if (inv.spawnError === 'ENOENT' || inv.spawnError === 'START') {
      appendCaller(
        2,
        inv.stderr.toString('utf8') || 'fauxnix: failed to start the selected PowerShell host\n',
      );
      exitCode = 127;
      spawnError = inv.spawnError;
      session.prevExit = exitCode;
      chainOk = false;
      continue;
    }

    if (inv.cancelled) {
      cancelled = true;
      exitCode = 130;
      session.prevExit = exitCode;
      chainOk = false;
      break;
    }

    // A killed host may have left the preceding call's checkpoint on disk.
    if (!inv.timedOut) afterSegment();

    const decodePref = resolveNativePref();
    // Captured protocol frames are always UTF-8. FAUXNIX_NATIVE_ENCODING is
    // consumed at the native-process boundary inside fx-native; applying it
    // again here double-decodes every translated/non-ASCII frame. Only bytes
    // written directly to the host's OS stderr pipe retain a native encoding.
    const segOut = decodeOutput(inv.stdout, 'utf8');
    const framedErr = decodeOutput(inv.stderr, 'utf8');
    const nativeErr = decodeOutput(inv.nativeStderr ?? Buffer.alloc(0), decodePref);
    let segErr = normalizeStderr(framedErr + nativeErr);

    if (inv.timedOut) {
      segErr += timeoutMessage;
    }

    // Write captured streams through the fds opened during preflight
    // (bash: the redirect refers to the open file, not the path). Reopening
    // the path would recreate a file the command just unlinked
    // (`rm out.txt > out.txt`).
    let redirectOk = true;
    const deliverCaptured = (dest: FdDest, data: string, fromStdout: boolean): void => {
      if (!data) return;
      if (dest.kind === 'nul') return;
      if (dest.kind === 'file') {
        try {
          writeToPrepFd(prepFds, dest.path, data);
        } catch (e) {
          if (fromStdout) {
            appendCaller(
              2,
              'bash: ' + dest.path + ': cannot create: ' + (e as Error).message + '\n',
            );
            exitCode = 1;
            redirectOk = false;
            appendCaller(1, data);
          } else {
            appendCaller(2, data);
          }
        }
        return;
      }
      appendCaller(dest.fd, data);
    };
    const deliverSpool = (dest: FdDest, spool: string | undefined, fromStdout: boolean): void => {
      if (!spool) return;
      if (dest.kind !== 'file') {
        throw new Error('fauxnix: host returned a spool for a non-file destination');
      }
      try {
        writeSpoolToPrepFd(prepFds, spool, dest.path);
      } catch (e) {
        appendCaller(
          2,
          'bash: ' + dest.path + ': cannot write: ' + (e as Error).message + '\n',
        );
        exitCode = 1;
        redirectOk = false;
      }
    };
    const spools = [inv.stdoutSpool, inv.stderrSpool, inv.nativeStderrSpool].filter(
      (file): file is string => !!file,
    );
    try {
      deliverCaptured(applyDests.stdout, segOut, true);
      if (inv.stdoutTruncated) closeCallerDest(applyDests.stdout);
      deliverCaptured(applyDests.stderr, segErr, false);
      if (inv.stderrTruncated) closeCallerDest(applyDests.stderr);
      deliverSpool(applyDests.stdout, inv.stdoutSpool, true);
      deliverSpool(applyDests.stderr, inv.stderrSpool, false);
      deliverSpool(applyDests.stderr, inv.nativeStderrSpool, false);
    } finally {
      for (const spool of spools) rmSync(spool, { force: true });
    }
    if (inv.truncated) truncated = true;
    exitCode = !redirectOk ? 1 : inv.timedOut ? 124 : inv.cancelled ? 130 : inv.exitCode;
    if (inv.timedOut) timedOut = true;
    session.prevExit = exitCode;
    chainOk = exitCode === 0;
    // Only inherit cwd from a segment that actually ran and whose
    // output redirects succeeded. A failed `cd dir > missing/out` must
    // not move later relative redirects.
    if (redirectOk && session.cwd) currentDir = session.cwd;
    if (inv.timedOut) break;
    } finally {
      closePrepFds(prepFds);
    }
  }

  return {
    stdout: out.text,
    stderr: err.text,
    exitCode,
    timedOut,
    cancelled,
    truncated: truncated || out.truncated || err.truncated,
    stdoutTruncated: out.truncated,
    stderrTruncated: err.truncated,
    stdoutPreview: out.preview,
    stderrPreview: err.preview,
    infrastructureError,
    spawnError,
  };
}

/** Copy a host spool into an already-open redirect fd with bounded memory. */
function writeSpoolToPrepFd(
  fds: Map<string, number>,
  file: string,
  target: string,
): void {
  const outFd = fds.get(target);
  if (outFd === undefined) throw new Error('fauxnix: redirect fd missing for ' + target);
  const inFd = openSync(file, 'r');
  const input = Buffer.allocUnsafe(65_536);
  try {
    while (true) {
      const n = readSync(inFd, input, 0, input.length, null);
      if (n <= 0) break;
      writeAllSync(outFd, input.subarray(0, n));
    }
  } finally {
    closeSync(inFd);
  }
}
