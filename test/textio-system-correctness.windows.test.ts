/** Real-runtime evidence is Windows-only; portable tests inspect generated code. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { resolvePowerShell } from '../src/powershell.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const selection = resolvePowerShell();
const runnable = process.platform === 'win32' && !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

describe.skipIf(!runnable)('text and system command regression execution', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-textio-correctness-'));
    writeFileSync(join(directory, 'lines.txt'), 'a\nb\nc\n');
    writeFileSync(join(directory, 'unicode.txt'), 'A😀e\u0301\n');
    writeFileSync(join(directory, 'empty.txt'), '');
    writeFileSync(join(directory, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 13, 10, 97]));
    writeFileSync(join(directory, 'pair.txt'), '甲乙');
    // C3 A9 alone is valid UTF-8. 81 40 forces GBK and has an ASCII trail.
    writeFileSync(join(directory, 'dbcs.txt'), Buffer.from([0xc3, 0xa9, 0x81, 0x40, 0x42]));
    // UTF-8 甲 followed by GBK 乙. A GBK decoder consumes the first LF.
    writeFileSync(join(directory, 'mixed.log'), Buffer.from([0xe7, 0x94, 0xb2, 10, 0xd2, 0xd2, 10]));
    writeFileSync(join(directory, 'blocks.log'), 'a'.repeat(65535) + '\n\nb');
    session = new FauxnixSession();
  });

  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('head limits short file previews and falls back for incomplete or non-ASCII prefixes (#323)', async () => {
    const run = (command: string) =>
      session.run(translateCommandList(parseCommand(command)), { cwd: directory });
    writeFileSync(join(directory, 'long'), 'x'.repeat(16385) + '\nend');
    writeFileSync(join(directory, 'large'), 'a\r\nb\r\n'.repeat(4096));
    writeFileSync(join(directory, 'boundary'), 'x'.repeat(16383) + '\r\nnext\n');
    // C3 A9 is valid UTF-8. The final GBK bytes beyond the probe select
    // the full-file decoder, which must interpret the first line too.
    writeFileSync(join(directory, 'mixed'), Buffer.concat([
      Buffer.from([0xc3, 0xa9, 10]), Buffer.alloc(17000, 97), Buffer.from([0xd6, 0xd0]),
    ]));
    const cases = [
      ['head -qn2 lines.txt', 'a\nb\n'],
      ['head -2 large', 'a\nb\n'],
      ['head -1 boundary', 'x'.repeat(16383) + '\n'],
      ['head -1 long', 'x'.repeat(16385) + '\n'],
      ['head -1 mixed', '茅\n'],
    ] as const;
    for (const [command, stdout] of cases) {
      expect(await run(command), command).toMatchObject({ exitCode: 0, stderr: '', stdout });
    }
  });

  it('reads ASCII byte ranges and falls back when GBK changes either boundary', async () => {
    const pad = Buffer.alloc(65537, 97);
    writeFileSync(join(directory, 'edges'), Buffer.concat([Buffer.from('start\r\n'), pad, Buffer.from('end\r\n')]));
    // C3 A9 looks like UTF-8 in isolation. The last GBK pair ends in ASCII '@'.
    writeFileSync(join(directory, 'mixed-edges'), Buffer.concat([
      Buffer.from([0xc3, 0xa9]), pad, Buffer.from([0x81, 0x40, 0x42]),
    ]));
    for (const [command, stdout] of [
      ['head -c 7 edges', 'start\r\n'],
      ['tail -c 5 < edges', 'end\r\n'],
      ['head -c 2 < mixed-edges', '茅'],
      ['tail -c 2 mixed-edges', 'B'],
      ['tail -c 0 edges', ''],
    ]) {
      const result = await session.run(translateCommandList(parseCommand(command)), { cwd: directory });
      expect(result, command).toMatchObject({ exitCode: 0, stderr: '', stdout });
    }
  });

  it.each([
    ['head -vn 2 lines.txt', '==> lines.txt <==\na\nb\n'],
    ['head -qc-2 lines.txt', 'a\nb\n'],
    ['head -c1 -n2 lines.txt', 'a\nb\n'],
    ['head -n -0 lines.txt', 'a\nb\nc\n'],
    ['head -c -0 lines.txt', 'a\nb\nc\n'],
    ['head -n 0 lines.txt', ''],
    ['head -c 0 lines.txt', ''],
    ['head -n +0002 lines.txt', 'a\nb\n'],
    ['head -vq -n1 lines.txt', 'a\n'],
    ['tail -vq -n1 lines.txt', 'c\n'],
    ['head -c 3 pair.txt', '甲'],
    ['tail -c 3 pair.txt', '乙'],
    ['head --bytes=-3 pair.txt', '甲'],
    ['tail --bytes=+4 pair.txt', '乙'],
    ['head -c 2 dbcs.txt', '茅'],
    ['head -c 3 dbcs.txt', '茅'],
    ['tail -c 2 dbcs.txt', 'B'],
    ["printf '甲乙' | head -c 3", '甲'],
    ["printf '甲乙' | tail -c -3", '乙'],
    ["printf 'A😀B' | head -c 4", 'A'],
    ["printf 'A😀B' | tail -c 4", 'B'],
    ["echo -Een 'a\\nb'", 'a\nb'],
    ["echo -neE 'a\\nb'", 'a\\nb'],
    ['printf -- --', '--'],
    ['date -u -d @0 --date=@1 +%s', '1\n'],
    ['date -u --date=@0 -ud@1 +%s', '1\n'],
    ['base64 -w4 --wrap=8 lines.txt', 'YQpiCmMK\n'],
    ['base64 --wrap=4 -w8 lines.txt', 'YQpiCmMK\n'],
    ['wc -m unicode.txt', '5 unicode.txt\n'],
    ['wc -m empty.txt', '0 empty.txt\n'],
    ["printf 'A😀é\\n' | wc -m", '5\n'],
    ['wc -l gbk.txt', '1 gbk.txt\n'],
    ['wc -c gbk.txt', '5 gbk.txt\n'],
    ['wc gbk.txt', '1 2 5 gbk.txt\n'],
    ['wc -lwmc gbk.txt', '1 2 4 5 gbk.txt\n'],
    ['wc -lc mixed.log', '2 7 mixed.log\n'],
    ['wc mixed.log', '2 1 7 mixed.log\n'],
    ['wc -l blocks.log mixed.log', '2 blocks.log\n2 mixed.log\n4 total\n'],
    ["printf 'a b' | wc -lc gbk.txt -", '1 5 gbk.txt\n0 3 -\n1 8 total\n'],
  ])('executes %s', async (command, stdout) => {
    const result = await session.run(translateCommandList(parseCommand(command)), { cwd: directory });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.replace(/\r\n/g, '\n')).toBe(stdout);
  });

  it.each([
    ['head -n 2147483648 lines.txt', 'head: invalid number of'],
    ['head -n invalid -n2 lines.txt', 'head: invalid number of'],
    ['base64 -w', 'base64: option requires an argument'],
    ['base64 --wrap=-1 lines.txt', 'base64: invalid wrap size'],
    ['base64 --wrap=bad -w0 lines.txt', 'base64: invalid wrap size'],
  ])('fails loudly for %s', async (command, error) => {
    const result = await session.run(translateCommandList(parseCommand(command)), { cwd: directory });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(error);
  });
});
