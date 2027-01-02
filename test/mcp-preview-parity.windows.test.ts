import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileCommand, FauxnixSession } from '../src/mcp-engine.js';

const previews = process.platform === 'win32' && process.env.FAUXNIX_MCP_PREVIEW !== '0';
const hasRg = previews && spawnSync('rg', ['--version'], { windowsHide: true }).status === 0;

describe.skipIf(!previews)('MCP preview parity', { timeout: 30_000 }, () => {
  const session = new FauxnixSession();
  let cwd: string;
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'fauxnix-preview-'));
    writeFileSync(join(cwd, 'log'), 'first\n\nnext\n\n\nlast\n');
  });
  afterAll(async () => {
    await session.dispose();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it('leaves trailing directory separators to the host and skips && on failure', async () => {
    for (const path of ['log/', "'log\\'"]) {
      const plans = compileCommand('wc -l ' + path + ' && echo PASS');
      expect(plans[0].preview).toBeUndefined();
      expect(await session.run(plans, { cwd })).toMatchObject({ stdout: '', exitCode: 1 });
    }
  });

  it('previews bounded ASCII bytes without a worker and keeps the original line endings', async () => {
    const cold = new FauxnixSession();
    writeFileSync(join(cwd, 'large'), 'start\r\n' + 'x'.repeat(1024 * 1024) + 'end\r\n');
    try {
      for (const [cmd, stdout] of [
        ['head -c 7 large', 'start\r\n'],
        ['head --bytes=5 < large', 'start'],
        ['tail -c5 < large', 'end\r\n'],
        ['tail --bytes 2 large', '\r\n'],
        ['tail -c0 large', ''],
        ['head -c 65536 log', 'first\n\nnext\n\n\nlast\n'],
      ]) {
        const quick = await cold.run(compileCommand(cmd), { cwd });
        expect(quick, cmd).toMatchObject({ stdout, stderr: '', exitCode: 0 });
        expect(cold.powerShellPid, cmd).toBeUndefined();
        expect(await session.run(compileCommand('FX_CHECK=1 ' + cmd), { cwd }), cmd)
          .toMatchObject({ stdout, stderr: '', exitCode: 0 });
      }
      expect(await cold.run(compileCommand('head -c 7 large'), { cwd, stdoutLimit: 3 }))
        .toMatchObject({ stdout: 'sta', truncated: true });
    } finally {
      await cold.dispose();
    }
  });

  it('falls back for ambiguous byte boundaries, other modes and extra redirects', async () => {
    writeFileSync(join(cwd, 'gbk'), Buffer.from([0xc3, 0xa9, 0x81, 0x40, 0x42]));
    for (const [cmd, stdout] of [['head -c2 gbk', '茅'], ['tail -c 2 < gbk', 'B']]) {
      const plans = compileCommand(cmd);
      expect(await plans[0].preview?.(cwd)).toBeUndefined();
      expect(await session.run(plans, { cwd }), cmd).toMatchObject({ stdout, exitCode: 0 });
    }
    for (const cmd of ['head -c -1 log', 'tail -c +1 log', 'head -c 65537 log', 'tail -1 < log',
      'head -c 2 log > out', 'tail -c 2 < missing < log', 'head -c 1 log < missing']) {
      expect(compileCommand(cmd)[0].preview, cmd).toBeUndefined();
    }
  });

  it.skipIf(!hasRg)('counts empty rg records in both head paths', async () => {
    writeFileSync(join(cwd, 'one'), 'first\n\nlast\n');
    for (const [cmd, stdout] of [
      ["rg '^' log | head -2", 'first\n\n'],
      ["rg '^$' log | head -1", '\n'],
      ["rg '^$' log | head -2", '\n\n'],
      ["rg '^$' one | head -1", '\n'],
      ['rg first log | head -1', 'first\n'],
      ['rg -l0 first log | head -1', 'log\0'],
      ['rg missing log | head -1', ''],
    ]) {
      for (const command of [cmd, 'FX_CHECK=1 ' + cmd]) {
        expect(await session.run(compileCommand(command), { cwd }), command)
          .toMatchObject({ stdout, stderr: '', exitCode: 0 });
      }
    }
  });
});
