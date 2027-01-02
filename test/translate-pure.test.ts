import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCli } from '../src/cli.js';
import { translateToolResult } from '../src/mcp.js';
import { parseCommand } from '../src/parser.js';
import {
  EXECUTE_TRANSLATION,
  PURE_SED_FILE_MESSAGE,
  PURE_TRANSLATION,
  translateCommandList,
} from '../src/translator.js';
import '../src/commands/install-all.js';

const readFileSpy = vi.mocked(readFileSync);

describe('side-effect-free translation', () => {
  beforeEach(() => {
    readFileSpy.mockClear();
  });

  it('rejects unsupported filename expansions before an earlier command can write', () => {
    for (const path of ['"log-$(echo x)"', 'log-$((1+1))', '"$@"', '"${a[1]}"']) {
      const list = parseCommand('echo first > marker; if true; then echo bad > ' + path + '; fi');
      expect(() => translateCommandList(list, PURE_TRANSLATION)).toThrow(/complex redirect target/);
    }
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('distinguishes quoted native data and switches from bare mounts and file operands', () => {
    const script = (command: string) => translateCommandList(parseCommand(command), PURE_TRANSLATION)[0].script;
    for (const name of ['node', 'command node', '$tool', 'xargs node']) {
      const result = script(name + " '/a/b' '/tmp/x' /s /d/work");
      for (const arg of ['/a/b', '/tmp/x', '/s', 'D:\\work']) expect(result).toContain("'" + arg + "'");
    }
    expect(script("cat '/d/file name'")).toContain("'D:\\file name'");
    expect(script("rg --color never '/a/b' src")).toContain("'/a/b'");
  });

  it.each([
    'sed -frules.sed input.txt',
    'sed -f rules.sed input.txt',
    "sed -f '\\\\server\\share\\rules.sed' input.txt",
    'sed -f CON input.txt',
    'echo "$(sed -f rules.sed input.txt)"',
    'env sed -f rules.sed input.txt',
    'command sed -f rules.sed input.txt',
    'timeout 1 sed -f rules.sed input.txt',
    'echo "$(env sed -f rules.sed input.txt)"',
    '[[ "$(env sed -f rules.sed input.txt)" == x ]]',
    'echo $(( $(env sed -f rules.sed input.txt) + 1 ))',
    'for x in "$(env sed -f rules.sed input.txt)"; do echo $x; done',
    'case "$(env sed -f rules.sed input.txt)" in x) echo x;; esac',
    'export X="$(env sed -f rules.sed input.txt)"',
  ])('rejects %s before reading the script operand', (command) => {
    expect(() => translateCommandList(parseCommand(command), PURE_TRANSLATION)).toThrow(
      PURE_SED_FILE_MESSAGE,
    );
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('keeps -- operands and regular -e translation side-effect free', () => {
    expect(() =>
      translateCommandList(parseCommand("sed -- 's/f/x/' -f"), PURE_TRANSLATION),
    ).not.toThrow();
    expect(() =>
      translateCommandList(parseCommand("sed -e 's/a/b/' input.txt"), PURE_TRANSLATION),
    ).not.toThrow();
    expect(() =>
      translateCommandList(parseCommand('command -v sed -f'), PURE_TRANSLATION),
    ).not.toThrow();
    expect(() =>
      translateCommandList(parseCommand('env -i sed -f rules.sed'), PURE_TRANSLATION),
    ).not.toThrow();
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('uses pure translation in the CLI and MCP entry points', async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      await expect(
        runCli(['translate', 'echo "$(env sed -f rules.sed input.txt)"']),
      ).rejects.toThrow(PURE_SED_FILE_MESSAGE);
    } finally {
      console.log = originalLog;
    }
    const result = translateToolResult('echo "$(timeout 1 sed -frules.sed input.txt)"');
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toBe(PURE_SED_FILE_MESSAGE);
    expect(logs).toEqual([]);
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('reads relative sed scripts only when binding the executable plan to a cwd', () => {
    const [plan] = translateCommandList(parseCommand('sed -f rules.sed input.txt'), EXECUTE_TRANSLATION);
    expect(readFileSpy).not.toHaveBeenCalled();
    readFileSpy.mockImplementationOnce(() => 's/a/b/');
    expect(plan.bodyForCwd!(resolve('work'))).toContain('$fx_r0');
    expect(readFileSpy).toHaveBeenCalledWith(resolve('work', 'rules.sed'), 'utf8');
    readFileSpy.mockImplementationOnce(() => 's/a/b/');
    expect(plan.script).toContain('$fx_r0');
    expect(readFileSpy).toHaveBeenLastCalledWith(resolve('rules.sed'), 'utf8');
  });
});
