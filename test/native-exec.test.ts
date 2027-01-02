import { afterEach, describe, expect, it, vi } from 'vitest';
import { execNative } from '../src/native-exec.js';

const options = {
  cwd: process.cwd(), env: process.env, timeoutMs: 10_000,
  stdoutLimit: 256 * 1024, stderrLimit: 64 * 1024, previewBytes: 16 * 1024,
};

describe('direct native input', () => {
  it.each([0, 7])('preserves exit %i when the child reads only one byte', async code => {
    const script = 'require("node:fs").readSync(0, Buffer.alloc(1), 0, 1, null); process.exitCode = ' + code;
    const result = await execNative(process.execPath, ['-e', script], 'x'.repeat(1024 * 1024), options);
    expect(result).toMatchObject({ exitCode: code, stderr: '' });
    expect(result.infrastructureError).toBeUndefined();
  });
});

describe.skipIf(process.platform !== 'win32')('direct Windows output', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('detects GBK on each stream and clips decoded text at a UTF-8 boundary', async () => {
    vi.stubEnv('FAUXNIX_NATIVE_ENCODING', undefined);
    const script = `
      const bytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
      process.stdout.write(bytes);
      process.stderr.write(bytes);
    `;
    const result = await execNative(process.execPath, ['-e', script], undefined, { ...options, stderrLimit: 5 });
    expect(result).toMatchObject({
      stdout: '中文', stderr: '中', stdoutTruncated: false, stderrTruncated: true, exitCode: 0,
    });
  });

  it.each([[undefined, '©'], ['ansi', '漏']] as const)('honors encoding %s for ambiguous bytes', async (pref, text) => {
    vi.stubEnv('FAUXNIX_NATIVE_ENCODING', pref);
    const args = ['-e', 'process.stdout.write(Buffer.from([0xc2, 0xa9]))'];
    expect((await execNative(process.execPath, args, undefined, options)).stdout).toBe(text);
  });

  it('keeps split code points and previews across the encoding probe boundary', async () => {
    vi.stubEnv('FAUXNIX_NATIVE_ENCODING', undefined);
    const script = `
      process.stdout.write('中' + 'x'.repeat(65532) + '🚀');
      process.stderr.write(Buffer.concat([Buffer.from([0xd6, 0xd0]), Buffer.alloc(65533, 120), Buffer.from([0xce, 0xc4])]));
    `;
    const result = await execNative(process.execPath, ['-e', script], undefined, {
      ...options, stdoutLimit: 8, stderrLimit: 6,
    });
    expect(result).toMatchObject({
      stdout: '中xxxxx', stderr: '中xxx', stdoutTruncated: true, stderrTruncated: true,
      stdoutPreview: { head: '中x', tail: '🚀' }, stderrPreview: { head: '中', tail: '文' },
    });
  });
});
