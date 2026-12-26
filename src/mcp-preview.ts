import { open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { wordToString, type ShellCommand, type Word } from './ast.js';
import { literalOfWord, normalizeLiteralPath } from './translator.js';

// The execution path still owns exit status, chain semantics, and UTF-8 clipping.
// A miss always returns to the already translated PowerShell command.
const MAX_PREVIEW_BYTES = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function literal(word: Word): string | undefined {
  if (!word.every(p => p.kind === 'Text' || p.kind === 'SingleQuoted' ||
      (p.kind === 'DoubleQuoted' && p.parts.every(part => part.kind === 'Text')))) return;
  return wordToString(word);
}

type Preview = (cwd: string) => Promise<string | undefined>;

/** Select from the AST only. Never inspect the filesystem at compile time. */
export function planPreview(cmd: ShellCommand): Preview | undefined {
  if (cmd.kind !== 'SimpleCommand' || !cmd.name || cmd.assignments.length || cmd.redirects.length) return;
  const name = literalOfWord(cmd.name);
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
  const operand = args.pop();
  const file = operand && /^\/[a-z]\//i.test(operand) ? normalizeLiteralPath(operand) : operand;
  if (!file || /^[-~\\/]|[*?[\]\0`]/.test(file) || args.some(a => a === undefined)) return;
  // No device paths, drive-relative paths or alternate data streams.
  if (file.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
      /(?:^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(file)) return;
  let start = 0;
  let end: number | undefined;
  if (name === 'head' || name === 'tail') {
    const count = args.length === 2 && args[0] === '-n' ? args[1]
      : args.length === 1 ? args[0]?.match(/^-(?:n)?(\d+)$/)?.[1]
      : args.length === 0 ? '10' : undefined;
    if (!count || !/^[1-9]\d{0,7}$/.test(count)) return;
    if (name === 'head') end = Number(count);
    else start = -Number(count);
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

  return async cwd => {
    const path = resolve(cwd, file);
    if (!/^[a-z]:[\\/]/i.test(path)) return;
    try {
      const handle = await open(path, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile()) return;
        if (name === 'wc' && args[0] === '-c') return info.size + ' ' + file + '\n';
        if (info.size > MAX_PREVIEW_BYTES) return;
        const bytes = Buffer.allocUnsafe(info.size + 1);
        if ((await handle.read(bytes)).bytesRead !== info.size) return;
        const text = utf8.decode(bytes.subarray(0, info.size));
        if (text.startsWith('\ufeff')) return;
        if (name === 'cat') return text;
        if (name === 'wc') {
          let count = 0;
          for (let i = 0; i < info.size; i++) if (bytes[i] === 10) count++;
          return count + ' ' + file + '\n';
        }
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        if (lines.at(-1) === '') lines.pop();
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
