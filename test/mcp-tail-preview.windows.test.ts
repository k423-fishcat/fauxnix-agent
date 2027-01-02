import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { compileCommand, FauxnixSession } from '../src/mcp-engine.js';

it.skipIf(process.platform !== 'win32' || process.env.FAUXNIX_MCP_PREVIEW === '0')(
  'previews only complete ASCII log tails and agrees with the host', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fauxnix-tail-'));
    const session = new FauxnixSession();
    const padding = 'x'.repeat(1024 * 1024);
    const file = join(cwd, 'large log');
    const command = 'tail -n 4 "large log"';
    const plans = compileCommand(command);
    try {
      writeFileSync(file, '\ufeff' + padding + '\n中文\r\none\r\ntwo\r\rlast');
      const quick = await session.run(plans, { cwd });
      expect(quick).toMatchObject({ stdout: 'one\ntwo\n\nlast\n', stderr: '', exitCode: 0 });
      expect(await session.run(plans, { cwd, stdoutLimit: 3 }))
        .toMatchObject({ stdout: 'one', truncated: true });
      expect(session.powerShellPid).toBeUndefined();
      expect(await session.run(compileCommand('FX_CHECK=1 ' + command), { cwd })).toEqual(quick);

      writeFileSync(file, padding + '\r\none\rtwo\nthree\r\n\r\n');
      expect(await plans[0].preview!(cwd)).toBe('one\ntwo\nthree\n\n');
      // The probe starts inside the first requested line, not at its boundary.
      writeFileSync(file, padding + '\nsecond\nthird\nlast\n');
      expect(await plans[0].preview!(cwd)).toBeUndefined();

      // C3 A9 is valid UTF-8, but the prefix outside the probe selects GBK.
      writeFileSync(file, Buffer.concat([
        Buffer.from([0xd6, 0xd0]), Buffer.from(padding + '\na\nb\nc\n'), Buffer.from([0xc3, 0xa9]),
      ]));
      expect(await plans[0].preview!(cwd)).toBeUndefined();
      expect(await session.run(plans, { cwd })).toMatchObject({ stdout: 'a\nb\nc\n茅\n', exitCode: 0 });
    } finally {
      await session.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000,
);
