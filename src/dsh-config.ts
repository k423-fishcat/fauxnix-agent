import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sameMcpLaunchTuple, type McpLaunchTuple } from './mcp-launch.js';

const plugin = '@deepseek-ai/dsh-mcp-client';
const patchName = 'cordis.patch.yml';
// Avoid loading a YAML parser in the stdio server and ordinary shell commands.
const require = createRequire(import.meta.url);

type DshStatus = {
  ok: boolean;
  detail: string;
  patch?: { path: string; contents: string };
};

function entries(text: string, launch?: McpLaunchTuple): boolean[] {
  const { parseDocument } = require('yaml') as typeof import('yaml');
  // Unknown tags (including dsh's !!js) are data, never evaluated here.
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error('invalid YAML');
  const rows = doc.toJS() ?? [];
  if (!Array.isArray(rows)) throw new Error('expected a patch list');
  const hits: boolean[] = [];
  for (const row of rows) {
    if (row?.insert != null && !Array.isArray(row.insert)) throw new Error('invalid insert');
    for (const item of [row, ...(row?.insert ?? [])]) {
      const cfg = item?.config;
      const same = !!launch && sameMcpLaunchTuple(cfg, launch);
      if (item?.id !== 'mcp-fauxnix' && cfg?.serverName !== 'fauxnix' && !same) continue;
      hits.push(same && item.name === plugin && !item.disabled && cfg.transport === 'stdio');
    }
  }
  return hits;
}

/** dsh overlays its home patch on each profile. Never add a second copy. */
export function inspectDsh(home: string, env: NodeJS.ProcessEnv, launch?: McpLaunchTuple, install = false): DshStatus {
  const root = env.DSH_HOME?.trim() || join(home, '.dsh');
  const profiles = join(root, 'profiles');
  const path = join(root, patchName);
  let reading = path;
  try {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const global = text ? entries(text, launch) : [];
    const configured: string[] = [];
    const defaults = ['web', 'headless'];
    const names = existsSync(profiles) ? readdirSync(profiles) : [];
    let managed = text.includes('ai-unified/sync.py');
    for (const name of names) {
      reading = join(profiles, name, patchName);
      if (!existsSync(reading)) continue;
      const source = readFileSync(reading, 'utf8');
      managed ||= source.includes('ai-unified/sync.py');
      const local = entries(source, launch);
      if (local.length && (global.length || local.length > 1 || !local[0])) {
        return { ok: false, detail: `duplicate, disabled or mismatched fauxnix entry (${reading})` };
      }
      if (local.length) configured.push(name);
    }
    if (global.length) {
      return global.length === 1 && global[0]
        ? { ok: true, detail: `fauxnix MCP configured globally (${path})` }
        : { ok: false, detail: `duplicate, disabled or mismatched fauxnix entry (${path})` };
    }
    if (configured.length) {
      const found = configured.join(', ');
      const missing = defaults.filter(name => !configured.includes(name));
      return missing.length
        ? { ok: false, detail: `configured in ${found}; missing in ${missing.join(', ')} — update profile patches` }
        : { ok: true, detail: `fauxnix MCP configured in profiles: ${found}` };
    }
    if (managed) return { ok: false, detail: 'fauxnix MCP not listed — update ai-unified/mcp-servers.json and sync' };
    if (!install || !launch) {
      if (!existsSync(path) && !defaults.some(name => names.includes(name))) {
        return { ok: true, detail: 'not detected — see README' };
      }
      return { ok: false, detail: 'fauxnix MCP not listed — run: fauxnix install --dsh' };
    }
    reading = path;
    const { stringify } = require('yaml') as typeof import('yaml');
    const addition = stringify([{ insert: [{
      id: 'mcp-fauxnix', name: plugin,
      config: { transport: 'stdio', serverName: 'fauxnix', toolLoading: 'on-demand',
        ...launch, toolCallTimeoutMs: 120000 },
    }] }], { lineWidth: 0 });
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    // Replace only an empty root sequence, never an indented array in a plugin config.
    const base = text.replace(/^((?:[ \t]*(?:#[^\r\n]*)?\r?\n)*)[ \t]*\[[ \t]*\][ \t]*(?=#|\r?\n|$)/, '$1');
    const contents = base + (base && !base.endsWith('\n') ? nl : '') + addition.replace(/\n/g, nl);
    const check = entries(contents, launch);
    if (check.length !== 1 || !check[0]) throw new Error('cannot append');
    return { ok: true, detail: `added global fauxnix MCP entry (${path})`, patch: { path, contents } };
  } catch {
    return { ok: false, detail: `unreadable or unsupported dsh patch (${reading})` };
  }
}
