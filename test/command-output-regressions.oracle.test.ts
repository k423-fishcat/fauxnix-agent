import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandOutputCases, commandOutputErrorCases, commandOutputFiles } from './command-output-regressions.fixtures.js';
import { bashEnv, resolveGitBash } from './differential/run.js';

// WindowsApps' bash.exe can launch WSL and add unrelated diagnostics to stderr.
const gitBash = process.platform === 'win32' ? resolveGitBash() : null;
const shell = gitBash ?? 'bash';
const env = gitBash ? bashEnv(gitBash) : { ...process.env, LC_ALL: 'C' };
const bash = spawnSync(shell, ['-c', 'command -v uniq && command -v tac'], { env });
describe.skipIf(bash.status !== 0)('command output Bash oracle', () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-command-output-oracle-'));
    for (const [name, contents] of Object.entries(commandOutputFiles)) {
      writeFileSync(join(directory, name), contents);
    }
  });
  afterAll(() => {
    // best-effort: spawned-bash files can stay AV-locked briefly after exit
    try { if (directory) rmSync(directory, { recursive: true, force: true }); } catch { /* temp cleaner owns it */ }
  });
  it.each(commandOutputCases)('%s', (command, stdout) => {
    const result = spawnSync(shell, ['-c', command], { cwd: directory, encoding: 'utf8', env });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
  it.each(commandOutputErrorCases)('retains errors from %s', (command, stdout) => {
    const result = spawnSync(shell, ['-c', command], { cwd: directory, encoding: 'utf8', env });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('missing.txt');
    expect(result.stdout).toBe(stdout);
  });
});
