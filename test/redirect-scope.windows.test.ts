import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileBatchSteps, compileCommand, FauxnixSession } from '../src/mcp-engine.js';

describe.skipIf(process.platform !== 'win32')('redirect scope and input fidelity', { timeout: 30_000 }, () => {
  let cwd: string;
  let session: FauxnixSession;
  const file = (name: string) => join(cwd, name);
  const contents = (name: string) => readFileSync(file(name), 'utf8');
  const run = (command: string) => session.run(compileCommand(command), { callCwd: cwd });

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'fauxnix-redirect-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it('uses the variable at execution, without overwriting the shortened name', async () => {
    writeFileSync(file('report-.txt'), 'ORIGINAL');
    const steps = ['tag=blue', 'printf NEW > "report-$tag.txt"', 'cat < report-${tag}.txt'];
    const batch = await session.runBatch(compileBatchSteps(steps.map(command => ({ command }))), { callCwd: cwd });
    expect(batch.stopReason).toBe('completed');
    expect(batch.results.map(r => r.stdout)).toEqual(['', '', 'NEW']);
    expect(contents('report-blue.txt')).toBe('NEW');
    expect(contents('report-.txt')).toBe('ORIGINAL');
  });

  it('keeps literal dollars and resolves each loop iteration under its current directory', async () => {
    mkdirSync(file('logs'));
    const r = await run("for v in 'a b' c; do printf %s \"$v\" >> \"$PWD/logs/$v\"; done; " +
      "printf a > 'logs/$v'; printf b >> logs/\\$v");
    expect(r).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(contents('logs/a b')).toBe('a b');
    expect(contents('logs/c')).toBe('c');
    expect(contents('logs/$v')).toBe('ab');
  });

  it('does not open an unbound or ambiguous path', async () => {
    for (const command of [
      'unset FX_NO_TAG; printf BAD > "lost-$FX_NO_TAG.txt"',
      "name='a b'; printf BAD > lost-$name.txt",
    ]) {
      expect(await run(command)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('ambiguous redirect') });
    }
    expect(existsSync(file('lost-.txt'))).toBe(false);
    expect(existsSync(file('lost-a b.txt'))).toBe(false);
  });

  it('only opens files on the selected path, then restores the surrounding streams', async () => {
    writeFileSync(file('kept'), 'ORIGINAL');
    const r = await run('if cat missing 2>/dev/null; then echo BAD > kept; else printf NEW > taken; echo end >> taken; fi; echo ok');
    expect(r).toMatchObject({ exitCode: 0, stdout: 'ok\n', stderr: '' });
    expect(contents('taken')).toBe('NEWend\n');
    expect(contents('kept')).toBe('ORIGINAL');
  });

  it('routes setup errors to the current stderr and does not run the command', async () => {
    const r = await run('if true; then echo BAD 2>errors > absent/out > untouched || echo recovered; fi');
    expect(r).toMatchObject({ exitCode: 0, stdout: 'recovered\n', stderr: '' });
    expect(contents('errors')).toContain('absent');
    expect(existsSync(file('untouched'))).toBe(false);
    expect(await run('if true; then cat missing > combined 2>&1; fi'))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: '' });
    expect(contents('combined')).toContain('cat: missing');
  });

  it('never strips the directory separator from a file redirect', async () => {
    writeFileSync(file('flag'), 'KEEP');
    for (const target of ['flag/', "'flag\\'"]) {
      for (const cmd of ['wc -c < ', 'printf BAD > ', 'printf BAD >> ']) {
        const result = await run(cmd + target + ' && echo PASS');
        expect(result, cmd + target).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('flag') });
        expect(contents('flag')).toBe('KEEP');
      }
    }
    expect(await run('printf BAD 2>setup-errors < flag/ > unopened')).toMatchObject({ exitCode: 1, stderr: '' });
    expect(contents('setup-errors')).toContain('flag/');
    expect(existsSync(file('unopened'))).toBe(false);
  });

  it('keeps earlier diagnostics on the caller when the final stage redirects stderr', async () => {
    const upstream = 'cat: upstream: No such file or directory\n';
    const downstream = 'cat: downstream: No such file or directory\n';
    expect(await run('cat upstream | cat 2>/dev/null'))
      .toMatchObject({ exitCode: 0, stdout: '', stderr: upstream });
    expect(await run('cat upstream | cat | cat downstream 2>&1 >/dev/null'))
      .toMatchObject({ exitCode: 1, stdout: downstream, stderr: upstream });
    expect(await run('cat upstream | cat downstream > both 2>&1'))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: upstream });
    expect(contents('both')).toBe(downstream);
    expect(await run('err=last; if true; then cat upstream | cat downstream 2>"$err"; cat upstream; fi'))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: upstream + upstream });
    expect(contents('last')).toBe(downstream);
  });

  it('separates native stage errors and retains the last exit status', async () => {
    writeFileSync(file('native-err'), 'initial\n');
    const r = await run("node -e 'console.error(\"earlier\")' | node -e 'console.error(\"last\");process.exitCode=7' 2>>native-err");
    expect(r).toMatchObject({ exitCode: 7, stdout: '', stderr: 'earlier\n' });
    expect(contents('native-err')).toBe('initial\nlast\n');
  });

  it('preserves redirected CRLF, blank lines and unterminated tails for native and translated consumers', async () => {
    const probe = "node -e 'process.stdout.write(require(\"node:fs\").readFileSync(0))' < in.txt";
    for (const text of ['a\r\n', '\n', '中\r\n\r\nlast', '']) {
      writeFileSync(file('in.txt'), text);
      expect(await run('wc -c < in.txt')).toMatchObject({ exitCode: 0, stdout: Buffer.byteLength(text) + '\n' });
      expect(await run('cat < in.txt')).toMatchObject({ exitCode: 0, stdout: text });
      expect(await run(probe)).toMatchObject({ exitCode: 0, stdout: text, stderr: '' });
    }
  });

  it('feeds a redirected stage instead of the pipe and keeps read line-oriented', async () => {
    writeFileSync(file('lines'), 'first\r\nsecond\n');
    const r = await run('f=lines; if true; then printf ignored | cat < "$f" > copy; read -r line < lines; echo "$line"; fi');
    expect(r).toMatchObject({ exitCode: 0, stdout: 'first\n', stderr: '' });
    expect(contents('copy')).toBe('first\r\nsecond\n');
  });

  it('counts and slices the original redirected bytes, including non-UTF-8 files', async () => {
    writeFileSync(file('mixed'), Buffer.from([0xe7, 0x94, 0xb2, 10, 0xd2, 0xd2, 10]));
    for (const cmd of ['wc -lc < mixed', 'printf ignored | wc -lc < mixed', 'f=mixed; if true; then wc -lc < "$f"; fi']) {
      expect(await run(cmd)).toMatchObject({ exitCode: 0, stdout: '      2       7\n', stderr: '' });
    }
    writeFileSync(file('gbk'), Buffer.from([0xbc, 0xd7, 0xd2, 0xd2]));
    expect(await run('wc -l < gbk')).toMatchObject({ exitCode: 0, stdout: '0\n' });
    expect(await run('head -c 2 < gbk')).toMatchObject({ exitCode: 0, stdout: '甲' });
    expect(await run('tail -c 2 < gbk')).toMatchObject({ exitCode: 0, stdout: '乙' });
    expect(await run('head -1 < gbk')).toMatchObject({ exitCode: 0, stdout: '甲乙' });
  });
});
