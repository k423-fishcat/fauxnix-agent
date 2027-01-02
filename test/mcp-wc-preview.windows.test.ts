import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileCommand, FauxnixSession } from '../src/mcp-engine.js';

describe.skipIf(process.platform !== 'win32' || process.env.FAUXNIX_MCP_PREVIEW === '0')('MCP wc -l', () => {
  it('counts raw LF across chunks and encodings without starting PowerShell', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fauxnix-wc-'));
    const session = new FauxnixSession();
    try {
      const plans = compileCommand('wc -l "large log"');
      const mixed = Buffer.from([0xe7, 0x94, 0xb2, 10, 0xd2, 0xd2, 10]); // UTF-8 甲, GBK 乙
      const dense = Buffer.alloc(1024 * 1024, 10);
      for (const [data, count] of [
        [Buffer.alloc(0), 0],
        [mixed, 2],
        [dense, dense.length],
        [Buffer.concat([dense, mixed, Buffer.from('\r\nlast')]), dense.length + 3],
      ] as const) {
        writeFileSync(join(cwd, 'large log'), data);
        expect(await session.run(plans, { cwd })).toMatchObject({
          stdout: count + ' large log\n', stderr: '', exitCode: 0,
        });
        const redirected = compileCommand('wc -l < "large log"; wc -c < "large log"');
        expect(await session.run(redirected, { cwd })).toMatchObject({
          stdout: count + '\n' + data.length + '\n', stderr: '', exitCode: 0,
        });
      }
      for (const cmd of ['wc -l < "$f"', 'wc -l < missing < log', 'wc -c < log > out', 'wc -l log < other']) {
        expect(compileCommand(cmd)[0].preview, cmd).toBeUndefined();
      }
      expect(session.powerShellPid).toBeUndefined();
    } finally {
      await session.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('stops between reads and never returns partial counts for a changing file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fauxnix-wc-'));
    const file = join(cwd, 'log');
    const preview = compileCommand('wc -l log')[0].preview!;
    try {
      for (const action of ['abort', 'grow', 'shrink']) {
        writeFileSync(file, Buffer.alloc(1024 * 1024, 120));
        let reads = 0;
        const result = await preview(cwd, () => {
          if (++reads !== 2) return false;
          if (action === 'abort') return true;
          if (action === 'grow') appendFileSync(file, '\n');
          else truncateSync(file, 0);
          return false;
        });
        expect(result).toBeUndefined();
        if (action === 'abort') expect(reads).toBe(2);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
