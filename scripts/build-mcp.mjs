import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const options = { bundle: true, platform: 'node', target: 'node22', write: false };
const require = createRequire(import.meta.url);
await mkdir('dist', { recursive: true });

// The host otherwise invokes the C# compiler twice on every cold start.
// Compile the exact same sources once for both Windows PowerShell and pwsh.
async function buildHostHelpers() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return '';
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  if (!existsSync(compiler)) return '';
  const { tsImport } = await import('tsx/esm/api');
  const { hostBootstrapScript } = await tsImport('../src/translator.ts', import.meta.url);
  const sources = [...hostBootstrapScript().matchAll(/Add-Type -TypeDefinition @'\n([\s\S]*?)\n'@/g)];
  if (sources.length !== 2) throw new Error('Check the PowerShell helper definitions before building');
  const dir = await mkdtemp(join(tmpdir(), 'fauxnix-host-build-'));
  try {
    const files = sources.map((_, i) => 'part' + i + '.cs');
    await Promise.all(files.map((file, i) => writeFile(join(dir, file), sources[i][1])));
    execFileSync(compiler, ['/nologo', '/target:library', '/out:Fauxnix.Host.dll', ...files],
      { cwd: dir, windowsHide: true, stdio: 'inherit' });
    return await readFile(join(dir, 'Fauxnix.Host.dll'), 'base64');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Never let a live reader observe a partially written engine, even on Windows.
async function publish(name, settings, validate) {
  const { outputFiles } = await build({ ...options, ...settings });
  const tmp = resolve('dist', '.build-' + process.pid + '-' + name);
  await writeFile(tmp, outputFiles[0].contents, { flag: 'wx' });
  try {
    validate?.(tmp);
    await rename(tmp, resolve('dist', name));
  } finally {
    await rm(tmp, { force: true });
  }
}

if (!process.argv.includes('--engine-only')) {
  // Keep discovery independent of CLI commands and the execution engine.
  await publish('mcp-server.js', {
    entryPoints: ['src/mcp-server.ts'],
    format: 'esm',
    external: ['./mcp-engine.js'],
    banner: { js: "import { createRequire as __makeRequire } from 'node:module'; const require = __makeRequire(import.meta.url);" },
  });
}

await publish('mcp-engine.cjs', {
  entryPoints: ['src/mcp-engine.ts'],
  format: 'cjs',
  banner: { js: "const engineUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': 'engineUrl', FAUXNIX_HOST_ASSEMBLY: JSON.stringify(await buildHostHelpers()) },
}, (file) => {
  const engine = require(file);
  if (!engine.compileCommand('echo ready').length || !engine.compileBatchSteps([{ command: 'true' }]).length) {
    throw new Error('MCP engine failed its compile probe');
  }
});
