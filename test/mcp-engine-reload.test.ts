import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Exercise the installed entry, in a private package with no source tree, no
// node_modules and no access to the user's live engine via relative imports.
let root: string;
let client: Client;
let bundle: string;
const original = readFileSync('dist/mcp-engine.cjs', 'utf8');
const replacement = original + `
const prior = module.exports;
module.exports = {
  ...prior,
  compileCommand: c => prior.compileCommand(c === 'fx_generation' ? 'echo generation2' : c),
  translateToolResult: () => ({content: [{type:'text',text:'generation2'}]})
};
`;

function publish(contents: string) {
  writeFileSync(bundle + '.new', contents);
  renameSync(bundle + '.new', bundle);
}

async function connect(auto = true) {
  root = mkdtempSync(join(tmpdir(), 'fauxnix live build '));
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, 'work'));
  for (const file of ['package.json', 'dist/index.js', 'dist/mcp-server.js', 'dist/runtime-support.js']) {
    copyFileSync(file, join(root, file));
  }
  bundle = join(root, 'dist', 'mcp-engine.cjs');
  publish(original);
  const transport = new StdioClientTransport({
    command: process.execPath,
    cwd: root,
    args: [join(root, 'dist', 'index.js'), 'mcp'],
    env: {
      ...getDefaultEnvironment(),
      SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
      PATH: process.env.Path ?? process.env.PATH ?? '',
      FAUXNIX_PS: process.env.FAUXNIX_PS ?? '',
      FAUXNIX_PWSH_PATH: process.env.FAUXNIX_PWSH_PATH ?? '',
      FAUXNIX_HOST_READY_TIMEOUT_MS: process.env.FAUXNIX_HOST_READY_TIMEOUT_MS ?? '',
      FAUXNIX_MCP_RELOAD: auto ? '1' : '0',
      FX_INHERITED: 'present',
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => undefined);
  client = new Client({ name: 'engine-test', version: '1' });
  await client.connect(transport);
}

// Allow the 90 s CI host handshake to finish before the SDK times out.
const call = (name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 }) as Promise<CallToolResult>;
const session = (action = 'status') => call('fauxnix_session', { action });
async function status() {
  const result = await session();
  return (result.content as { text: string }[])[0].text;
}
const translate = () => call('fauxnix_translate', { command: 'echo hello' });
const bash = (command: string) => call('bash', { command });
const mounted = (file: string) => join(root, file).replaceAll('\\', '/').replace(/^([a-z]):/i, '/$1');
afterEach(async () => {
  await client?.close();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('published MCP engine', { timeout: 210_000 }, () => {
  it('runs argv and UTF-8 stdin literally in a one-call directory without PowerShell', async () => {
    await connect();
    const { tools } = await client.listTools();
    for (const name of ['exec', 'bash', 'bash_batch']) {
      const tool = tools.find(t => t.name === name);
      expect(tool?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
      expect(tool?.inputSchema.properties).toHaveProperty('cwd');
    }
    const argv = ['', 'a b', 'x"y', 'C:\\two words\\', '/a/b', '/tmp/x', '/dev/null',
      '$HOME', '%PATH%', '$(echo bad) > file', '*.ts', 'a&b|c', '{"x":"中文"}', 'a\nb'];
    const stdin = '第一行\r\n$variable\n"quoted"\\\u0000end';
    const probe = 'const fs = require("node:fs"); process.stdout.write(JSON.stringify([' +
      'process.argv.slice(1), fs.readFileSync(0, "utf8"), require("node:path").basename(process.cwd())]))';
    const result = await call('exec', { file: 'node', args: ['-e', probe, ...argv], stdin, cwd: 'work' });
    expect(result.structuredContent).toMatchObject({
      exitCode: 0, stdout: JSON.stringify([argv, stdin, 'work']), stderr: '', truncated: false,
    });
    const next = await call('exec', { file: process.execPath, args: ['-e', probe] });
    expect(next.structuredContent?.stdout).toBe(JSON.stringify([[], '', root.split(/[\\/]/).pop()]));
    expect(await status()).toContain('PowerShell: not running');
  });

  it('bounds both direct streams, distinguishes exit from launch failure and recovers after timeout', async () => {
    await connect();
    const file = process.execPath;
    const args = ['-e', 'process.stdout.write("中😀" + "x".repeat(500000)); process.stderr.write("oops"); process.exitCode = 9'];
    const clipped = await call('exec', { file, args, stdout_limit_bytes: 6, stderr_limit_bytes: 0 });
    expect(clipped.isError).not.toBe(true);
    expect(clipped.structuredContent).toMatchObject({ exitCode: 9, stdout: '中', stderr: '', truncated: true });
    const timed = await call('exec', { file, args: ['-e', 'setInterval(() => {}, 1000)'], timeout_ms: 1000 });
    expect(timed.structuredContent).toMatchObject({ exitCode: 124, timedOut: true, cancelled: false });
    const missing = await call('exec', { file: 'no-such-exe-fauxnix-test' });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent?.exitCode).toBe(127);
    if (process.platform === 'win32') {
      const shim = await call('exec', { file: 'tool.cmd' });
      expect(shim.isError).toBe(true);
      expect(shim.structuredContent?.stderr).toContain('.cmd');
    }
    expect((await call('exec', { file, args: ['-v'] })).structuredContent?.exitCode).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')('stops a direct exec child tree at timeout', async () => {
    await connect();
    const probe = [
      'const child = require("node:child_process").spawn(process.execPath,',
      '  ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", windowsHide: true });',
      'console.log(child.pid);',
    ].join('\n');
    const result = await call('exec', { file: process.execPath, args: ['-e', probe], timeout_ms: 1500 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ exitCode: 124, timedOut: true });
    const pid = Number(result.structuredContent?.stdout);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 1500 });
  });

  it('rejects a missing or non-directory cwd before any step executes', async () => {
    await connect();
    const command = 'echo wrong > touched';
    const batch = await call('bash_batch', { cwd: 'package.json', steps: [{ command }], stderr_limit_bytes: 0 });
    expect(batch.structuredContent).toMatchObject({
      preflightOk: false, stepsCompleted: 0, steps: [{ status: 'skipped' }], truncated: true,
    });
    expect(JSON.stringify(batch.content)).not.toContain('package.json');
    const bad = await call('bash', { cwd: 'missing', command, stderr_limit_bytes: 5 });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ exitCode: 2, truncated: true });
    expect(Buffer.byteLength(String(bad.structuredContent?.stderr))).toBe(5);
    await call('exec', { file: process.execPath, args: ['-e', 'process.exitCode = 7'] });
    const direct = await call('exec', {
      file: process.execPath, args: ['-e', 'require("node:fs").writeFileSync("touched", "")'],
      cwd: 'missing', stderr_limit_bytes: 0,
    });
    expect(direct.isError).toBe(true);
    expect(direct.structuredContent).toMatchObject({ exitCode: 2, stderr: '', truncated: true });
    expect(JSON.stringify(direct.content)).not.toContain('missing');
    expect(existsSync(join(root, 'touched'))).toBe(false);
    expect(await status()).toContain('PowerShell: not running');
    if (process.platform === 'win32') {
      const next = await bash('echo $?');
      expect(next.structuredContent, JSON.stringify(next.content)).toMatchObject({ exitCode: 0, stdout: '2\n' });
    }
  });

  it.skipIf(process.platform !== 'win32')('scopes cwd across batch steps but keeps exports, unsets and exit status', async () => {
    await connect();
    mkdirSync(join(root, 'work', 'sub project'));
    const initial = (await bash('pwd')).structuredContent?.stdout;
    expect((await bash('cd work')).structuredContent?.exitCode).toBe(0);
    const work = (await bash('pwd')).structuredContent?.stdout;
    const batch = await call('bash_batch', {
      cwd: mounted('work/sub project'),
      steps: ['printf in > note', 'pushd ..', 'cat "sub project/note"', 'export FX_TEST=ok; unset FX_INHERITED; false']
        .map(command => ({ command })),
    });
    expect(batch.structuredContent).toMatchObject({
      stopReason: 'command_failed', steps: [{ exitCode: 0 }, { exitCode: 0 }, { stdout: 'in' }, { exitCode: 1 }],
    });
    expect((await bash('echo "$?/$FX_TEST/$FX_INHERITED"; dirs')).structuredContent?.stdout).toBe('1/ok/\n' + work);
    const probe = 'console.log([process.env.FX_TEST, process.env.FX_INHERITED, process.env.FAUXNIX_ENV_FILE, process.env.FAUXNIX_ARG0].join("/")); process.exitCode = 7';
    const direct = await call('exec', { file: 'node', args: ['-e', probe], cwd: 'sub project' });
    expect(direct.structuredContent).toMatchObject({ stdout: 'ok///\n', exitCode: 7 });
    expect((await bash('echo $?; cd -')).structuredContent?.stdout).toBe('7\n' + initial);
    const scoped = await call('bash', { cwd: 'work', command: 'cd "' + mounted('work/sub project') + '" && cat note' });
    expect(scoped.structuredContent?.stdout).toBe('in');
    await session('release');
    expect((await bash('pwd; cd -')).structuredContent?.stdout).toBe(String(initial) + work);
  });

  it.skipIf(process.platform !== 'win32')('keeps single and double quoted native data identical', async () => {
    await connect();
    const probe = "node -e 'console.log(JSON.stringify(process.argv.slice(1)))'";
    const command = "value='/a/b'; set -- '/tmp/x'; " + probe +
      " '/a/b' \"/a/b\" '/tmp/x' '/dev/null' /s \"$value\" \"$1\"; echo /a/b; printf '%s' '/tmp/x'";
    const result = await bash(command);
    expect(result.structuredContent).toMatchObject({
      exitCode: 0, stdout: '["/a/b","/a/b","/tmp/x","/dev/null","/s","/a/b","/tmp/x"]\n/a/b\n/tmp/x',
    });
    const nested = await bash("echo $0; node -e 'console.log([process.env.FAUXNIX_ARG0, process.env.FAUXNIX_ENV_FILE].join(\"/\"))'");
    expect(nested.structuredContent?.stdout).toBe('bash\n/\n');
  });

  it.skipIf(process.platform !== 'win32')('reads files without starting a worker and agrees with PowerShell', async () => {
    await connect();
    const file = 'work/内容 1.txt';
    writeFileSync(join(root, file), '零\r\none\r\n\r\nthree\nlast');
    const commands = ['pwd', 'cat "' + file + '"', ...[
      'head -2', 'tail -n 2', "sed -n '2,4p'", "sed -n '5p'", 'wc -l', 'wc -c',
    ].map(op => op + " '" + file + "'"), 'head -1 "' + mounted(file) + '"', 'wc -c "' + mounted(file) + '"'];
    const run = async (list: string[]) => (await call('bash_batch', {
      steps: list.map(command => ({ command })),
    })).structuredContent;
    const quick = await run(commands);
    expect(quick?.stopReason).toBe('completed');
    expect(quick?.steps).toContainEqual(expect.objectContaining({ stdout: '零\n' }));
    writeFileSync(join(root, 'work/big.bin'), Buffer.alloc(1024 * 1024 + 1, 0xff));
    expect((await bash('wc -c work/big.bin')).structuredContent)
      .toMatchObject({ stdout: '1048577 work/big.bin\n', exitCode: 0 });
    expect(await status()).toContain('PowerShell: not running');
    const clipped = await call('bash', { command: commands[1], stdout_limit_bytes: 2 });
    expect(clipped.structuredContent).toMatchObject({ stdout: '', truncated: true });
    // A command-local variable forces ordinary translation without changing the read.
    const normal = await run(commands.map(command => 'FX_CHECK=1 ' + command));
    expect(await status()).toMatch(/PowerShell: PID \d+/);
    expect(quick?.steps).toEqual(normal?.steps);
    writeFileSync(join(root, file), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    expect((await bash(commands[1])).structuredContent?.stdout).toBe('中文');
    expect((await bash('cat missing.txt || head -1 "' + file + '"; echo $?')).structuredContent)
      .toMatchObject({ stdout: '中文\n0\n', exitCode: 0 });
  });

  it.skipIf(process.platform !== 'win32' || spawnSync('rg', ['--version'], { windowsHide: true }).status !== 0)(
    'expands unquoted rg paths after cd and preserves search patterns, -g and quoted paths', async () => {
      await connect();
      for (const file of ['one.ts', 'two.ts', 'more files.ts', 'other.txt']) {
        writeFileSync(join(root, 'work', file), 'needle\n');
      }
      const steps = [
        'cd work', 'rg -l needle *.ts', 'rg -l needle {one,two}.ts',
        "rg -l 'n.*le' -g '*.ts' .", "rg -l needle '*.ts'", 'rg -l needle nope*.ts',
        'rg -l needle "' + mounted('work/more files.ts') + '"',
      ].map(command => ({ command }));
      const result = await call('bash_batch', { steps, stop_on_error: false });
      const rows = result.structuredContent?.steps as Array<{ exitCode: number; stdout: string; stderr: string }>;
      expect(rows.map(r => r.exitCode)).toEqual([0, 0, 0, 0, 2, 2, 0]);
      expect(rows[1].stdout.trim().split(/\r?\n/).sort()).toEqual(['more files.ts', 'one.ts', 'two.ts']);
      expect(rows[2].stdout.trim().split(/\r?\n/).sort()).toEqual(['one.ts', 'two.ts']);
      expect(rows[3].stdout).not.toContain('other.txt');
      expect(rows[5].stderr).toContain('nope*.ts');
      writeFileSync(join(root, 'work/paths.ts'), '/a/b\n/tmp/x\n');
      const literal = await bash("rg --no-heading -F '/a/b' *.ts");
      expect(literal.structuredContent).toMatchObject({ exitCode: 0, stdout: 'paths.ts:/a/b\n' });
      expect((await bash("rg -F -e '/tmp/x' paths.ts")).structuredContent)
        .toMatchObject({ exitCode: 0, stdout: '/tmp/x\n' });
      for (const options of ['--color never', '--color=never --sort path', '--column --max-depth 1']) {
        const found = await bash("rg " + options + " -l -F '/a/b' *.ts");
        expect(found.structuredContent).toMatchObject({ exitCode: 0, stdout: 'paths.ts\n' });
      }

      // A command-local assignment forces the generic pipeline for comparison.
      for (const command of [
        'rg -n --sort path needle one.ts two.ts | head -1',
        'rg needle one.ts | head -n 2',
        'rg missing one.ts | head -1 && echo $?',
        'rg -n --sort path needle one.ts two.ts other.txt absent.ts | head -1',
      ]) {
        const quick = await bash(command);
        const normal = await bash('FX_CHECK=1 ' + command);
        expect(quick.structuredContent).toMatchObject({ exitCode: 0 });
        if (command.includes('absent.ts')) expect(quick.structuredContent?.stderr).toContain('absent.ts');
        expect(quick.structuredContent).toEqual(normal.structuredContent);
      }
      const clipped = await call('bash', {
        command: 'rg -n --sort path needle one.ts two.ts | head -1', stdout_limit_bytes: 3,
      });
      expect(clipped.structuredContent).toMatchObject({ stdout: 'one', exitCode: 0, truncated: true });
    });

  it('keeps the last working engine on failure and retries the next build on demand', async () => {
    await connect(false);
    const initial = await status();
    expect(initial).toContain('PowerShell: not running');
    publish('throw new Error("broken candidate")');
    expect((await session('reload')).isError).toBe(true);
    expect(await status()).toContain('kept previous engine');
    expect((await translate()).isError).not.toBe(true);
    publish(replacement);
    expect(JSON.stringify((await translate()).content)).not.toContain('generation2');
    expect((await session('reload')).isError).not.toBe(true);
    expect((await translate()).content).toEqual([{ type: 'text', text: 'generation2' }]);
    expect(await status()).toContain('PowerShell: not running');
  });

  it.skipIf(process.platform !== 'win32')('switches after a whole batch, never replays and keeps shell state', async () => {
    await connect();
    const first = await bash('cd work; export FX_KEEP=ok; unset FX_INHERITED; set -- arg');
    expect(first.structuredContent?.exitCode, JSON.stringify(first.content)).toBe(0);
    const before = await status();
    const batch = call('bash_batch', { steps: [
      { command: 'printf once >> events.txt; sleep 1' }, { command: 'false' },
    ] });
    const events = join(root, 'work', 'events.txt');
    await vi.waitFor(() => expect(existsSync(events)).toBe(true), { timeout: 5000 });
    publish(replacement);
    const next = bash('echo "$?/$FX_KEEP/$1/$FX_INHERITED"; cat events.txt');
    expect((await batch).structuredContent?.stopReason).toBe('command_failed');
    expect((await next).structuredContent).toMatchObject({
      sessionId: first.structuredContent?.sessionId, stdout: '1/ok/arg/\nonce',
    });
    const after = await status();
    expect(after.match(/server: .+/)?.[0]).toBe(before.match(/server: .+/)?.[0]);
    expect(after.match(/PowerShell: PID \d+/)?.[0]).not.toBe(before.match(/PowerShell: PID \d+/)?.[0]);
    expect((await bash('fx_generation')).structuredContent?.stdout).toBe('generation2\n');
    expect(readFileSync(events, 'utf8')).toBe('once');
    publish('module.exports = {engineApi: 999}');
    expect((await bash('fx_generation')).structuredContent?.stdout).toBe('generation2\n');
    expect(await status()).toContain('reload failed');
    const clipped = await call('bash', { command: 'printf abcdef', stdout_limit_bytes: 3 });
    expect(clipped.structuredContent).toMatchObject({ stdout: 'abc', truncated: true });
    expect(JSON.stringify(clipped.content)).toContain('output truncated');
    expect((await session('release')).isError).not.toBe(true);
    expect(await status()).toContain('PowerShell: not running');
    expect((await bash('echo "$FX_KEEP/$1"')).structuredContent?.stdout).toBe('ok/arg\n');
  });

  it.skipIf(process.platform !== 'win32')('defers updates for functions until an explicit reset', async () => {
    await connect();
    expect((await bash('test_fn() { echo saved; }')).structuredContent?.exitCode).toBe(0);
    expect((await session('release')).isError).toBe(true);
    publish(replacement);
    expect((await session('reload')).isError).toBe(true);
    expect(await status()).toContain('reload deferred');
    expect((await bash('test_fn')).structuredContent?.stdout).toBe('saved\n');
    await session('reset');
    expect((await bash('fx_generation')).structuredContent?.stdout).toBe('generation2\n');
  });
});
