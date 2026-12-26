import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { runInstall } from '../src/install.js';
import { resolveMcpLaunchTuple } from '../src/mcp-launch.js';
import { fixtureDoctorReport } from './doctor-fixture.js';

const launch = resolveMcpLaunchTuple();
if (!launch.ok) throw new Error(launch.reason);
const expected = launch.value;
let home: string;
let agy: string;
let dsh: string;
let global: string;
const options = () => ({ home, cwd: home, env: { DSH_HOME: dsh } });
const doctor = () => fixtureDoctorReport({ ...options(), strict: true });
const read = (path: string) => readFileSync(path, 'utf8');
function put(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fauxnix-harness-'));
  agy = join(home, '.gemini', 'config', 'mcp_config.json');
  dsh = join(home, 'custom-dsh');
  global = join(dsh, 'cordis.patch.yml');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('Antigravity and dsh', () => {
  it('deduplicates agy, preserves other servers, and recognizes the legacy desktop config separately', async () => {
    put(agy, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));
    const legacy = join(home, '.gemini', 'antigravity', 'mcp_config.json');
    put(legacy, '{}');
    const install = runInstall(['--agy', '--antigravity'], options());
    expect(install.ok).toBe(true);
    expect(install.lines).toHaveLength(1);
    expect(JSON.parse(read(agy)).mcpServers).toEqual({ other: { command: 'other' }, fauxnix: expected });
    expect(read(legacy)).toBe('{}');
    const report = await doctor();
    expect(report.ok).toBe(true);
    expect(report.lines.join('\n')).toMatch(/antigravity\/agy\s+: fauxnix MCP configured/);
    expect(report.lines.join('\n')).toContain('antigravity (legacy)');
  });

  it('leaves disabled registrations disabled and reports them', async () => {
    const source = JSON.stringify({ mcpServers: { fauxnix: { ...expected, disabled: true } } });
    put(agy, source);
    expect(runInstall(['--agy'], options()).ok).toBe(false);
    expect(read(agy)).toBe(source);
    expect((await doctor()).ok).toBe(false);
  });

  it('appends one global patch without evaluating !!js or rewriting unrelated YAML', async () => {
    const source = "# keep\r\n- id: other\r\n  disabled: !!js process.platform === 'win32'\r\n  config:\r\n    list:\r\n      []\r\n";
    put(global, source);
    expect(runInstall(['--dsh'], options()).ok).toBe(true);
    const text = read(global);
    expect(text.startsWith(source)).toBe(true);
    expect(parse(text.slice(source.length))[0].insert[0].config).toMatchObject({
      ...expected, serverName: 'fauxnix', transport: 'stdio', toolLoading: 'on-demand',
    });
    expect(runInstall(['--dsh'], options()).ok).toBe(true);
    expect(read(global)).toBe(text);
    expect((await doctor()).ok).toBe(true);
  });

  it('recognizes managed profiles, refuses partial coverage and detects double registration', async () => {
    const web = join(dsh, 'profiles', 'web', 'cordis.patch.yml');
    const headless = join(dsh, 'profiles', 'headless', 'cordis.patch.yml');
    const source = '# ai-unified/sync.py\n- insert: ' + JSON.stringify([{
      id: 'mcp-fauxnix', name: '@deepseek-ai/dsh-mcp-client',
      config: { ...expected, transport: 'stdio', serverName: 'fauxnix' },
    }]);
    put(web, source);
    expect(runInstall(['--dsh'], options()).lines[0]).toContain('missing in headless');
    mkdirSync(dirname(headless), { recursive: true });
    expect(runInstall(['--dsh'], options()).ok).toBe(false);
    expect((await doctor()).ok).toBe(false);
    expect(existsSync(global)).toBe(false);
    put(headless, '[]');
    expect(runInstall(['--dsh'], options()).ok).toBe(false);
    expect((await doctor()).ok).toBe(false);
    put(headless, source);
    expect(runInstall(['--dsh'], options()).ok).toBe(true);
    expect(existsSync(global)).toBe(false);
    expect((await doctor()).ok).toBe(true);
    put(global, source);
    expect((await doctor()).ok).toBe(false);
  });

  it('rejects broken YAML without rewriting and supports the empty root list', () => {
    put(global, '- insert: [');
    expect(runInstall(['--dsh'], options()).ok).toBe(false);
    expect(read(global)).toBe('- insert: [');
    put(global, '# patch\n[]\n');
    expect(runInstall(['--dsh'], options()).ok).toBe(true);
    expect(parse(read(global))).toHaveLength(1);
  });
});
