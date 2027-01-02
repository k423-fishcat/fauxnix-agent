import { isAscii } from 'node:buffer';
import { open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { wordToString, type ShellCommand, type Word } from './ast.js';
import { literalOfWord, normalizeLiteralPath, PURE_TRANSLATION, translateSimple, type SegmentPlan } from './translator.js';

// The execution path still owns exit status, chain semantics, and UTF-8 clipping.
// A miss always returns to the already translated PowerShell command.
const MAX_PREVIEW_BYTES = 1024 * 1024;
const BYTE_PROBE_LIMIT = 64 * 1024;
const TAIL_PROBE_BYTES = 16 * 1024;
const WC_CHUNK_BYTES = 256 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function literal(word: Word): string | undefined {
  if (!word.every(p => p.kind === 'Text' || p.kind === 'SingleQuoted' ||
      (p.kind === 'DoubleQuoted' && p.parts.every(part => part.kind === 'Text')))) return;
  return wordToString(word);
}

function countLF(bytes: Buffer): number {
  // indexOf skips long runs quickly, but a call per byte is costly for dense LF.
  let count = 0;
  let start = 0;
  while (count * 32 < bytes.length) {
    const lf = bytes.indexOf(10, start);
    if (lf < 0) return count;
    count++;
    start = lf + 1;
  }
  for (let i = start; i < bytes.length; i++) if (bytes[i] === 10) count++;
  return count;
}

function lineCount(args: (string | undefined)[]): number | undefined {
  const count = args.length === 2 && args[0] === '-n' ? args[1]
    : args.length === 1 ? args[0]?.match(/^-(?:n)?(\d+)$/)?.[1]
    : args.length === 0 ? '10' : undefined;
  return count && /^[1-9]\d{0,7}$/.test(count) ? Number(count) : undefined;
}

/** Limit replay of the native spool, not matches per file. rg still runs once to
 * completion, including diagnostics for files beyond the requested prefix. */
export function rgHeadBody(commands: ShellCommand[], fallback: string): string {
  const [search, head] = commands;
  if (commands.length !== 2 || search.kind !== 'SimpleCommand' || head.kind !== 'SimpleCommand' ||
      !search.name || literalOfWord(search.name) !== 'rg' || !head.name || literalOfWord(head.name) !== 'head' ||
      search.assignments.length || head.assignments.length || search.redirects.length || head.redirects.length ||
      search.args.some(word => {
        const arg = literal(word);
        return arg === undefined || /^(?:--null(?:-data)?$|-[^-]*0)/.test(arg);
      })) return fallback;
  const count = lineCount(head.args.map(literal));
  if (!count) return fallback;

  // rg terminates each match, even a single blank line. Leave NUL-delimited
  // output to the ordinary pipeline, which preserves the raw stream.
  return [
    'if ($global:fx_fnmap) {',
    fallback,
    '} else {',
    '  function __fx_search {',
    translateSimple(search, 'first', false, PURE_TRANSLATION, { skipFunctions: true }),
    '  }',
    '  $fx_lines = @(__fx_search | Select-Object -First ' + count + ')',
    '  if ($fx_lines.Count) {',
    '    [Console]::Out.Write([string]::Join([string][char]10, [string[]]$fx_lines) + [char]10)',
    '  }',
    '  $script:fx_exit = 0',
    '}',
  ].join('\n');
}

/** Select from the AST only. Never inspect the filesystem at compile time. */
export function planPreview(cmd: ShellCommand): SegmentPlan['preview'] {
  if (cmd.kind !== 'SimpleCommand' || !cmd.name || cmd.assignments.length) return;
  const name = literalOfWord(cmd.name);
  const input = cmd.redirects[0];
  // Never skip a file open, an expansion or an output side effect.
  if (input && (cmd.redirects.length !== 1 || input.op !== '<' || input.targetWord ||
      (name !== 'wc' && name !== 'head' && name !== 'tail'))) return;
  if (name === 'pwd' && !cmd.args.length) {
    return async cwd => {
      // TEMP often includes an 8.3 username. Get-Location prints the long name.
      // Leave ordinary logical paths alone so pwd does not resolve junctions.
      if (/~\d+(?:[\\/]|$)/.test(cwd)) {
        try { cwd = await realpath(cwd); } catch { return; }
      }
      return cwd.replaceAll('\\', '/').replace(/^([a-z]):/i, (_, drive) => '/' + drive.toLowerCase()) + '\n';
    };
  }
  if (!name || !['head', 'tail', 'cat', 'sed', 'wc'].includes(name) || !cmd.args.length) return;
  const args = cmd.args.map(literal);
  const operand = input ? input.target : args.pop();
  const file = operand && /^\/[a-z]\//i.test(operand) ? normalizeLiteralPath(operand) : operand;
  if (!file || /^[-~\\/]|[*?[\]\0`]/.test(file) || args.some(a => a === undefined)) return;
  // resolve() would strip a trailing separator and accept a file as a directory.
  if (/[\\/]$/.test(file)) return;
  // No device paths, drive-relative paths or alternate data streams.
  if (file.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
      /(?:^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(file)) return;
  let start = 0;
  let end: number | undefined;
  let byteCount: number | undefined;
  if (name === 'head' || name === 'tail') {
    const bytes = args.length === 2 && (args[0] === '-c' || args[0] === '--bytes') ? args[1]
      : args.length === 1 ? args[0]?.match(/^(?:-c|--bytes=)(\d+)$/)?.[1] : undefined;
    if (bytes !== undefined) {
      if (!/^\d{1,5}$/.test(bytes) || Number(bytes) > BYTE_PROBE_LIMIT) return;
      byteCount = Number(bytes);
    } else {
      const count = lineCount(args);
      if (input || !count) return;
      if (name === 'head') end = count;
      else start = -count;
    }
  } else if (name === 'sed') {
    if (args.length !== 2 || args[0] !== '-n') return;
    const range = args[1]?.match(/^([1-9]\d{0,7})(?:,([1-9]\d{0,7}))?p$/);
    if (!range) return;
    start = Number(range[1]) - 1;
    end = Number(range[2] ?? range[1]);
    if (end <= start) return;
  } else if (name === 'wc') {
    if (args.length !== 1 || (args[0] !== '-l' && args[0] !== '-c')) return;
  } else if (args.length) return;

  return async (cwd, stopped) => {
    const path = resolve(cwd, file);
    if (!/^[a-z]:[\\/]/i.test(path)) return;
    try {
      const handle = await open(path, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile()) return;
        if (byteCount !== undefined) {
          const take = Math.min(info.size, byteCount);
          const start = name === 'tail' ? info.size - take : 0;
          // A GBK lead byte just before the slice can consume an ASCII byte.
          const guard = start > 0 ? 1 : 0;
          const size = take + guard;
          const bytes = Buffer.allocUnsafe(size + 1);
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, start - guard);
          if (bytesRead !== Math.min(bytes.length, info.size - start + guard) ||
              !isAscii(bytes.subarray(0, size))) return;
          return bytes.toString('ascii', guard, size);
        }
        if (name === 'wc') {
          const suffix = input ? '\n' : ' ' + file + '\n';
          if (args[0] === '-c') return info.size + suffix;
          // Count raw LF, independent of encoding. Read past the last expected
          // byte to detect growth, including at an exact chunk boundary.
          const chunk = Buffer.allocUnsafe(Math.min(info.size + 1, WC_CHUNK_BYTES));
          let count = 0;
          for (let pos = 0; pos <= info.size; pos += chunk.length) {
            if (stopped?.()) return;
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos);
            if (bytesRead !== Math.min(chunk.length, info.size - pos)) return;
            count += countLF(chunk.subarray(0, bytesRead));
          }
          return count + suffix;
        }
        const probeTail = info.size > MAX_PREVIEW_BYTES;
        if (probeTail && name !== 'tail') return;
        const size = probeTail ? TAIL_PROBE_BYTES : info.size;
        const bytes = Buffer.allocUnsafe(size + 1);
        if ((await handle.read(bytes, 0, bytes.length, info.size - size)).bytesRead !== size) return;
        let offset = 0;
        if (probeTail) {
          // Only ASCII is independent of the whole-file UTF-8/GBK decision.
          // A GBK lead byte outside the run might consume its first byte.
          offset = size;
          while (offset && bytes[offset - 1] > 0 && bytes[offset - 1] < 128) offset--;
          offset++;
        }
        const text = utf8.decode(bytes.subarray(offset, size));
        if (text.startsWith('\ufeff')) return;
        if (name === 'cat') return text;
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        if (lines.at(-1) === '') lines.pop();
        // The first line of a suffix may start in the middle of a record.
        if (probeTail && lines.length <= -start) return;
        const selected = lines.slice(start, end);
        return selected.length ? selected.join('\n') + '\n' : '';
      } finally {
        await handle.close();
      }
    } catch {
      // Preserve the host's GBK detection and command-specific errors.
      return undefined;
    }
  };
}
