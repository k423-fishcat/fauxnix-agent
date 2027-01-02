import { isAscii } from 'node:buffer';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveNativePref } from './encoding.js';
import { OutputCapture } from './utf8.js';
import type { ExecResult } from './executor.js';

interface NativeOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  stdoutLimit: number;
  stderrLimit: number;
  previewBytes?: number;
}

// Windows normally searches cwd before PATH. A project-local node.exe must
// only run when explicitly requested, not when an agent asks for "node".
function executable(file: string, env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32') return file;
  const shim = 'exec: .cmd/.bat shims need a shell; use bash or the underlying executable';
  if (/\.(cmd|bat)$/i.test(file)) throw new Error(shim);
  if (/[\\/:]/.test(file)) return file;
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  const names = /\.(exe|com)$/i.test(file) ? [file] : [file + '.exe', file + '.com'];
  const dirs = (env[key ?? 'PATH'] ?? '').split(';')
    .map(entry => entry.replace(/^"|"$/g, '')).filter(path.isAbsolute);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      } catch {
        // An inaccessible PATH entry must not hide a later executable.
      }
    }
  }
  if (dirs.some(dir => ['.cmd', '.bat'].some(ext => existsSync(path.join(dir, file + ext))))) throw new Error(shim);
  throw Object.assign(new Error('exec: executable not found on PATH: ' + file), { code: 'ENOENT' });
}

// Decode across chunk boundaries. Keep draining after reaching the limit so
// a verbose child can still exit, but never resume after a clipped character.
function capture(limit: number, previewBytes = 0) {
  const pref = resolveNativePref();
  let decoder = new TextDecoder(pref, { ignoreBOM: true });
  const stream = new OutputCapture(limit, Math.min(previewBytes, limit));

  // Windows tools may write GBK. Probe each stream independently, passing
  // ASCII straight through and retaining at most 64 KiB for strict UTF-8.
  let remaining = process.platform === 'win32' && pref === 'utf8' && limit ? 64 * 1024 : 0;
  let sample: Buffer | undefined;
  function write(chunk?: Buffer) {
    if (stream.truncated && !stream.previewBytes) return;
    if (chunk && remaining > 0) {
      if (!sample && isAscii(chunk)) {
        remaining -= chunk.length;
      } else {
        sample ??= Buffer.allocUnsafe(remaining);
        const n = chunk.copy(sample, sample.length - remaining);
        remaining -= n;
        if (n === chunk.length) return;
        chunk = chunk.subarray(n);
      }
    }
    if (sample) {
      const bytes = sample.subarray(0, sample.length - remaining);
      // The probe boundary, unlike EOF, may fall inside a UTF-8 character.
      try {
        new TextDecoder('utf8', { fatal: true }).decode(bytes, { stream: !!chunk });
      } catch {
        decoder = new TextDecoder('gbk', { ignoreBOM: true });
      }
      stream.append(decoder.decode(bytes, { stream: true }));
      sample = undefined;
    }
    stream.append(decoder.decode(chunk, { stream: !!chunk }));
  }
  return {
    write,
    finish(diagnostic = '') {
      write();
      stream.append(diagnostic);
      return stream;
    },
  };
}

/** One direct invocation. Never join argv, evaluate shell syntax or retry through cmd.exe. */
export function execNative(
  file: string, args: string[], stdin: string | undefined, opts: NativeOptions,
): Promise<ExecResult> {
  return new Promise(resolve => {
    const stdout = capture(opts.stdoutLimit, opts.previewBytes);
    const stderr = capture(opts.stderrLimit, opts.previewBytes);
    let child: ChildProcessWithoutNullStreams;
    let failure: NodeJS.ErrnoException | undefined;
    let ioError: Error | undefined;
    let timedOut = false;
    let cancelled = opts.signal?.aborted ?? false;
    let timer: NodeJS.Timeout | undefined;
    function finish(code: number | null) {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', cancel);
      const missing = failure?.code === 'ENOENT';
      const out = stdout.finish();
      const err = stderr.finish(failure?.message ?? ioError?.message);
      resolve({
        stdout: out.text, stderr: err.text, timedOut, cancelled,
        exitCode: cancelled ? 130 : timedOut ? 124 : missing ? 127 : failure ? 126 : ioError ? 1 : code ?? 1,
        truncated: out.truncated || err.truncated,
        stdoutTruncated: out.truncated, stderrTruncated: err.truncated,
        stdoutPreview: out.preview, stderrPreview: err.preview,
        ...(failure && { spawnError: missing ? 'ENOENT' : 'START' }),
        ...(ioError && { infrastructureError: true }),
      });
    }
    function stop() {
      // Only this direct invocation owns the tree. Never look up a PID once
      // its process has exited, even if descendants still hold the pipes.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const root = process.env.SystemRoot;
        if (process.platform === 'win32' && root && /^[a-z]:[\\/]/i.test(root)) {
          spawnSync(path.join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore', timeout: 2000,
          });
        }
        // Use the original process handle even if tree termination was unavailable.
        child.kill('SIGKILL');
      }
      // A grandchild may still have copies of the pipe handles.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    function cancel() {
      if (timedOut) return;
      cancelled = true;
      stop();
    }
    if (cancelled) return finish(null);
    try {
      child = spawn(executable(file, opts.env), args, {
        cwd: opts.cwd, env: opts.env, shell: false, windowsHide: true, stdio: 'pipe',
      });
    } catch (error) {
      failure = error as NodeJS.ErrnoException;
      return finish(null);
    }
    child.once('error', error => { failure = error; });
    child.once('close', finish);
    child.stdout.on('data', stdout.write);
    child.stderr.on('data', stderr.write);
    function streamFailed(error: Error) {
      if (!cancelled && !timedOut) ioError ??= error;
    }
    child.stdout.on('error', streamFailed);
    child.stderr.on('error', streamFailed);
    // Early readers (e.g. rg -m 1) can close stdin with write EOF on Windows.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET' && error.code !== 'EOF') streamFailed(error);
    });
    opts.signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      if (cancelled) return;
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    child.stdin.end(stdin ?? '', 'utf8');
  });
}
