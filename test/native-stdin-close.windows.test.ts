import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

describe.skipIf(process.platform !== 'win32')('native pipeline early readers', { timeout: 30_000 }, () => {
  let cwd: string;
  let session: FauxnixSession;

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'fauxnix-early-stdin-'));
    writeFileSync(join(cwd, 'input.log'), 'hit\n' + 'b'.repeat(1024 * 1024) + '\n');
    session = new FauxnixSession();
  });

  afterAll(async () => {
    await session?.dispose();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it.each([0, 7])('drains both streams and keeps exit %i after a one-byte read', async exitCode => {
    const script = [
      'const fs = require("node:fs"), byte = Buffer.alloc(1)',
      'fs.readSync(0, byte, 0, 1, null)',
      'fs.closeSync(0)',
      'console.log(byte.toString())',
      'console.error("done")',
      'process.exitCode = ' + exitCode,
    ].join('; ');
    const command = `cat input.log | node -e '${script}' && echo yes`;
    const result = await session.run(translateCommandList(parseCommand(command)), { cwd });
    expect(result).toMatchObject({ exitCode, stdout: exitCode ? 'h\n' : 'h\nyes\n', stderr: 'done\n' });
  });
});
