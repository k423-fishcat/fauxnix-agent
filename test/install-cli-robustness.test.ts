import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  run: vi.fn(),
  dispose: vi.fn(),
  prewarm: vi.fn(),
  env: {} as Record<string, string>,
}));

vi.mock('../src/executor.js', () => ({
  FauxnixSession: vi.fn(function () { return session; }),
  installSessionExitCleanup: vi.fn(),
  cleanupSessionStateSync: vi.fn(),
}));

vi.mock('../src/facade-launch.js', () => ({
  installClaudeShell: vi.fn(async () => []),
  uninstallClaudeShell: vi.fn(async () => []),
}));

import { runCli } from '../src/cli.js';
import { hasCodexFauxnix } from '../src/doctor.js';
import { installClaudeShell, uninstallClaudeShell } from '../src/facade-launch.js';
import { runFacade } from '../src/facade.js';
import { runInstall } from '../src/install.js';

let savedExitCode: typeof process.exitCode;
let savedArg0: string | undefined;
const directories: string[] = [];

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedArg0 = process.env.FAUXNIX_ARG0;
  session.run.mockReset().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
  session.dispose.mockReset().mockResolvedValue(undefined);
  session.prewarm.mockReset().mockResolvedValue(undefined);
  session.env = {};
});

afterEach(() => {
  process.exitCode = savedExitCode;
  if (savedArg0 === undefined) delete process.env.FAUXNIX_ARG0;
  else process.env.FAUXNIX_ARG0 = savedArg0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempHome(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fauxnix-install-cli-'));
  directories.push(directory);
  return directory;
}

describe('CLI session lifecycle', () => {
  it('disposes the session when execution rejects', async () => {
    const failure = new Error('host stopped');
    session.run.mockRejectedValueOnce(failure);
    await expect(runCli(['echo hello'])).rejects.toBe(failure);
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('disposes the session when writing output fails', async () => {
    session.run.mockResolvedValueOnce({ stdout: 'hello\n', stderr: '', exitCode: 0 });
    const failure = new Error('output closed');
    vi.spyOn(process.stdout, 'write').mockImplementationOnce(() => { throw failure; });
    await expect(runCli(['echo hello'])).rejects.toBe(failure);
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('sets the exit code without forcing buffered output to be discarded', async () => {
    session.run.mockResolvedValueOnce({ stdout: 'hello\n', stderr: 'detail\n', exitCode: 3 });
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(false);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await runCli(['echo hello']);
    expect(stdout).toHaveBeenCalledWith('hello\n');
    expect(stderr).toHaveBeenCalledWith('detail\n');
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(3);
  });

  it('allows facade output to drain and does not fall through to command execution', async () => {
    session.run.mockResolvedValueOnce({ stdout: 'hello\n', stderr: '', exitCode: 7 });
    vi.spyOn(process.stdout, 'write').mockReturnValue(false);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await runCli(['facade', '-c', 'echo hello']);
    expect(session.run).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(7);
  });
});

describe('facade one-shot robustness', () => {
  it('accepts an explicitly empty command string', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runFacade(['-c', ''])).toBe(0);
    expect(session.run).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('still rejects a missing command operand', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runFacade(['-c'])).toBe(2);
    expect(stderr).toHaveBeenCalledWith('bash: -c: option requires an argument\n');
    expect(session.run).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it.each([null, undefined, 'host stopped'])('reports non-Error rejection %s without throwing', async (failure) => {
    session.run.mockRejectedValueOnce(failure);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runFacade(['-c', 'echo hello'])).toBe(2);
    expect(stderr).toHaveBeenCalledWith(`bash: -c: ${String(failure)}\n`);
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('keeps the invocation name scoped to the facade session', async () => {
    process.env.FAUXNIX_ARG0 = 'parent-name';
    expect(await runFacade(['-c', 'echo hello', 'facade-name'])).toBe(0);
    expect(session.env.FAUXNIX_ARG0).toBe('facade-name');
    expect(process.env.FAUXNIX_ARG0).toBe('parent-name');
  });

  it('prints startup diagnostics when positional setup fails', async () => {
    session.run.mockResolvedValueOnce({ stdout: '', stderr: 'host unavailable\n', exitCode: 127 });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await runFacade(['-c', 'echo hello', 'name', 'arg'])).toBe(127);
    expect(stderr).toHaveBeenCalledWith('host unavailable\n');
    expect(session.run).toHaveBeenCalledOnce();
  });

  it('continues the marker queue after a non-Error rejection', async () => {
    const input = new PassThrough();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    session.run.mockRejectedValueOnce(null);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const completion = runFacade([]);
    await Promise.resolve();
    input.end('<bash-input>echo first</bash-input><bash-input>echo second</bash-input>');
    expect(await completion).toBe(0);
    expect(stderr).toHaveBeenCalledWith('fauxnix: facade: null\n');
    expect(stdout.mock.calls.map(([text]) => text)).toEqual([
      '<bash-exit>127</bash-exit>\n',
      '<bash-exit>0</bash-exit>\n',
    ]);
    expect(session.run).toHaveBeenCalledTimes(2);
    expect(session.dispose).toHaveBeenCalledOnce();
  });
});

describe('Claude shell installer arguments', () => {
  beforeEach(() => {
    vi.mocked(installClaudeShell).mockClear();
    vi.mocked(uninstallClaudeShell).mockClear();
    process.exitCode = undefined;
  });

  it.each([
    ['--claude-shell', '--help'],
    ['-h', '--claude-shell-off'],
  ])('shows help for %s %s without changing the launcher', async (...args) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runCli(['install', ...args]);
    expect(log).toHaveBeenCalledWith('Usage:');
    expect(process.exitCode).toBeUndefined();
    expect(installClaudeShell).not.toHaveBeenCalled();
    expect(uninstallClaudeShell).not.toHaveBeenCalled();
  });

  it.each([
    ['--claude-shell-off', '--claude-shell'],
    ['--codex', '--claude-shell-off'],
    ['--claude-shell', '--unknown'],
  ])('rejects %s %s without changing the launcher', async (...args) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const home = tempHome();
    vi.stubEnv('CODEX_HOME', home);
    await runCli(['install', ...args]);
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(home, 'config.toml'))).toBe(false);
    expect(installClaudeShell).not.toHaveBeenCalled();
    expect(uninstallClaudeShell).not.toHaveBeenCalled();
  });

  it('accepts each shell action on its own', async () => {
    await runCli(['install', '--claude-shell']);
    expect(installClaudeShell).toHaveBeenCalledOnce();
    expect(uninstallClaudeShell).not.toHaveBeenCalled();
    await runCli(['install', '--claude-shell-off']);
    expect(installClaudeShell).toHaveBeenCalledOnce();
    expect(uninstallClaudeShell).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('installer config compatibility', () => {
  it.each([
    { command: ['fauxnix', 'mcp'] },
    { command: 'fauxnix', args: ['mcp'] },
  ])('keeps OpenCode settings when upgrading $command', (launcher) => {
    const home = tempHome();
    mkdirSync(join(home, 'opencode'));
    const path = join(home, 'opencode', 'opencode.json');
    const settings = { type: 'local', enabled: false, environment: { FAUXNIX_PS: 'pwsh' }, timeout: 60_000 };
    const fauxnix = { ...settings, ...launcher };
    writeFileSync(path, JSON.stringify({ mcp: { servers: { fauxnix } } }));
    const report = runInstall(['--opencode'], { home, env: { XDG_CONFIG_HOME: home } });
    expect(report.ok).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).mcp.servers.fauxnix).toEqual({
      ...settings, command: [process.execPath, join(process.cwd(), 'dist', 'index.js'), 'mcp'],
    });
  });

  it.each([
    { command: ['fauxnix', 'mcp', '--custom'] },
    { command: 'fauxnix', args: ['mcp', '--custom'] },
  ])('leaves custom OpenCode arguments untouched for $command', (launcher) => {
    const home = tempHome();
    mkdirSync(join(home, 'opencode'));
    const path = join(home, 'opencode', 'opencode.json');
    const original = JSON.stringify({ mcp: { fauxnix: { type: 'local', ...launcher } } });
    writeFileSync(path, original);
    const report = runInstall(['--opencode'], { home, env: { XDG_CONFIG_HOME: home } });
    expect(report.ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it.each([
    '[ mcp_servers . fauxnix ]',
    '["mcp_servers"."fauxnix"]',
    "[ 'mcp_servers' . 'fauxnix' ]",
  ])('recognizes a valid TOML table header %s without appending a duplicate', (header) => {
    const home = tempHome();
    mkdirSync(join(home, '.codex'));
    const path = join(home, '.codex', 'config.toml');
    const original = `${header}\ncommand = "fauxnix"\nargs = ["mcp"]\n`;
    writeFileSync(path, original);
    expect(hasCodexFauxnix(original)).toBe(true);
    const report = runInstall(['--codex'], { home, env: {} });
    expect(report.ok).toBe(true);
    expect(report.lines[0]).toContain('already configured');
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('recognizes a differently named server in a spaced TOML table', () => {
    expect(hasCodexFauxnix('[ mcp_servers . shell ]\ncommand = "fauxnix"\n')).toBe(true);
  });

  it.each([
    ['an intervening setting', 'enabled = false\nargs = ["mcp"]\n'],
    ['another server', 'args = [\'mcp\']\n\n[mcp_servers.other]\ncommand = "other"\nargs = ["mcp"]\n'],
  ])('does not rewrite a custom Codex launcher across %s', (_, tail) => {
    const home = tempHome();
    const path = join(home, 'config.toml');
    const original = '[mcp_servers.fauxnix]\ncommand = "fauxnix"\n' + tail;
    writeFileSync(path, original);
    const report = runInstall(['--codex'], { home, env: { CODEX_HOME: home } });
    expect(report.ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('upgrades only the old Codex launcher, preserving BOM, CRLF and the next table', () => {
    const home = tempHome();
    const path = join(home, 'config.toml');
    const header = '\uFEFF[mcp_servers.fauxnix]\r\n';
    const next = '\r\n[mcp_servers.other]\r\ncommand = "other"\r\nargs = ["mcp"]\r\n';
    writeFileSync(path, header + 'command = "fauxnix"\r\nargs = ["mcp"]\r\n' + next);
    const report = runInstall(['--codex'], { home, env: { CODEX_HOME: home } });
    expect(report.ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(
      header + `command = '${process.execPath}'\r\nargs = ['${join(process.cwd(), 'dist', 'index.js')}', 'mcp']\r\n` + next,
    );
  });

  it('does not confuse neighboring TOML tables with the MCP server table', () => {
    expect(hasCodexFauxnix('[ mcp_servers . other ]\ncommand = "other"\n[tool]\ncommand = "fauxnix"\n')).toBe(false);
  });
});
