import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInstall } from '../src/install.js';
import { fixtureDoctorReport } from './doctor-fixture.js';

const launch = { command: process.execPath, args: [join(process.cwd(), 'dist', 'index.js'), 'mcp'] };
const filename = 'claude_desktop_config.json';
const read = (path: string) => readFileSync(path, 'utf8');
let home: string;
let desktop: string;
let code: string;
let env: NodeJS.ProcessEnv;
const options = () => ({ home, cwd: home, env });
const install = () => runInstall(['--claude-desktop'], options());
const doctor = () => fixtureDoctorReport({ ...options(), strict: true });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fauxnix-claude-'));
  env = {
    APPDATA: join(home, 'My Roaming'), LOCALAPPDATA: join(home, 'My Local'),
    CLAUDE_CONFIG_DIR: join(home, 'My Code'),
  };
  desktop = join(env.APPDATA!, 'Claude', filename);
  code = join(env.CLAUDE_CONFIG_DIR!, '.claude.json');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('Claude Code and Desktop Chat', () => {
  it('keeps the two targets independent and connects using the generated desktop entry', async () => {
    expect(runInstall(['--claude'], options()).ok).toBe(true);
    expect(existsSync(desktop)).toBe(false);
    const before = read(code);
    const both = runInstall(['--claude', '--claude-desktop', '--claude-desktop'], options());
    expect(both.ok).toBe(true);
    expect(both.lines).toHaveLength(2);
    expect(read(code)).toBe(before);
    const entry = JSON.parse(read(desktop)).mcpServers.fauxnix;
    expect(entry).toEqual(launch);
    expect(JSON.parse(before).mcpServers.fauxnix).toEqual(entry);
    const report = await doctor();
    expect(report.ok).toBe(true);
    expect(report.lines.join('\n')).toMatch(/claude-desktop\s+: fauxnix MCP configured/);

    const client = new Client({ name: 'desktop-config-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ ...entry, cwd: home }));
      expect((await client.listTools()).tools.map(t => t.name)).toContain('fauxnix_session');
      expect((await client.callTool({ name: 'fauxnix_session', arguments: { action: 'status' } })).isError)
        .not.toBe(true);
    } finally {
      await client.close();
    }
  }, 15_000);

  it('upgrades only the legacy launcher and keeps desktop preferences and other servers', () => {
    const prefs = { preferences: { sidebarMode: 'chat' } };
    const other = { command: 'other' };
    const settings = { env: { FAUXNIX_PS: 'pwsh' } };
    const legacy = { command: 'fauxnix', args: ['mcp'], ...settings };
    mkdirSync(dirname(desktop), { recursive: true });
    writeFileSync(desktop, '\uFEFF' + JSON.stringify({ ...prefs, mcpServers: { other, fauxnix: legacy } }));
    expect(install().ok).toBe(true);
    expect(existsSync(code)).toBe(false);
    const patched = read(desktop);
    expect(JSON.parse(patched)).toEqual({ ...prefs, mcpServers: { other, fauxnix: { ...launch, ...settings } } });
    expect(install().lines[0]).toContain('already configured');
    expect(read(desktop)).toBe(patched);
  });

  it('uses the Windows fallback and follows MSIX virtualization for both install and doctor', async () => {
    env = {};
    const classic = join(home, 'AppData', 'Roaming', 'Claude', filename);
    expect(install().ok).toBe(true);
    expect(JSON.parse(read(classic)).mcpServers.fauxnix).toEqual(launch);
    const msix = join(home, 'AppData', 'Local', 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
    mkdirSync(msix, { recursive: true });
    writeFileSync(classic, '{}');
    expect(install().ok).toBe(true);
    expect(read(classic)).toBe('{}');
    expect(JSON.parse(read(join(msix, filename))).mcpServers.fauxnix).toEqual(launch);
    expect((await doctor()).lines.join('\n')).toContain(join(msix, filename));
  });

  it.each([
    '{invalid',
    '{"mcpServers":[]}',
    JSON.stringify({ mcpServers: { fauxnix: { command: 'custom' } } }),
    JSON.stringify({ mcpServers: { fauxnix: { ...launch, disabled: true } } }),
    JSON.stringify({ mcpServers: { fauxnix: launch, duplicate: launch } }),
  ])('preserves conflicting or malformed config %# and flags it in strict mode', async source => {
    mkdirSync(dirname(desktop), { recursive: true });
    writeFileSync(desktop, source);
    expect(install().ok).toBe(false);
    expect(read(desktop)).toBe(source);
    expect((await doctor()).ok).toBe(false);
  });
});
