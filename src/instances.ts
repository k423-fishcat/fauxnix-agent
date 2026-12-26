import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { encodeCommand } from './encoding.js';
import { resolveMcpLaunchTuple } from './mcp-launch.js';
import { resolvePowerShell } from './powershell.js';

// Only return counts for this installation. Command lines never leave the probe.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$entry = $env:FAUXNIX_PROBE_ENTRY
$build = (Get-Item -LiteralPath $entry).LastWriteTime
$pattern = '\s"?' + [regex]::Escape($entry) + '"?\s+"?mcp"?\s*$'
$all = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='pwsh.exe' OR Name='powershell.exe'" -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine,PrivatePageCount
$servers = @($all | Where-Object { $_.Name -eq 'node.exe' -and ($_.CommandLine -replace '/', '\') -match $pattern })
if (!$servers.Count) { 'instances  : no stdio servers for this installation'; return }
foreach ($group in ($servers | Group-Object ParentProcessId)) {
  $parent = Get-Process -Id $group.Name -ErrorAction SilentlyContinue
  $label = if ($parent -and $parent.StartTime -le $group.Group[0].CreationDate) { $parent.ProcessName } else { 'unknown' }
  $workers = @($all | Where-Object {
    $_.Name -ne 'node.exe' -and $_.ParentProcessId -in $group.Group.ProcessId -and
      $_.CommandLine -match 'fauxnix-\d+-[a-f0-9]{24}[\\/]host\.ps1"?$'
  })
  $old = @($group.Group | Where-Object { $_.CreationDate -lt $build }).Count
  $bytes = (@($group.Group) + $workers | Measure-Object PrivatePageCount -Sum).Sum
  'instances  : {0} PID {1}: {2} MCP, {3} PowerShell, {4} MiB private, {5} started before build' -f $label,$group.Name,$group.Count,$workers.Count,[math]::Round($bytes/1MB),$old
}
`;

export async function instanceReport(): Promise<string> {
  const launch = resolveMcpLaunchTuple();
  const shell = resolvePowerShell();
  if (process.platform !== 'win32' || shell.error || !launch.ok) {
    return 'instances  : requires Windows, PowerShell and the built entry';
  }
  try {
    const { stdout } = await promisify(execFile)(shell.executable,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(script)],
      { windowsHide: true, timeout: 15_000, env: { ...process.env, FAUXNIX_PROBE_ENTRY: launch.value.args[0] } });
    return stdout.trim();
  } catch {
    return 'instances  : unavailable — could not query Win32_Process';
  }
}
