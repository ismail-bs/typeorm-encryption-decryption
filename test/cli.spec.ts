import { describe, expect, it } from 'vitest';
import { run } from '../src/cli';

const call = (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const stderr = { write: (text: string) => err.push(text), isTTY: true };
  const code = run(argv, { write: (text: string) => out.push(text) }, stderr);
  return { code, out: out.join(''), err: err.join('') };
};

describe('generate-key', () => {
  it('prints one base64 key, advice on stderr', () => {
    const { code, out, err } = call('generate-key');
    expect(code).toBe(0);
    expect(Buffer.from(out.trim(), 'base64')).toHaveLength(32);
    expect(err).toContain('secret manager');
    expect(err).not.toContain(out.trim());
  });
  it('prints several hex keys', () => {
    const lines = call('generate-key', '--count', '3', '--format', 'hex').out.trim().split('\n');
    expect(new Set(lines).size).toBe(3);
    for (const line of lines) expect(line).toMatch(/^[0-9a-f]{64}$/);
  });
  it('prints help', () => {
    for (const argv of [[], ['--help'], ['-h'], ['help']]) {
      expect(call(...argv)).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
    }
  });
  it('fails on wrong use', () => {
    for (const argv of [
      ['nope'],
      ['generate-key', '--count', '0'],
      ['generate-key', '--count', 'x'],
      ['generate-key', '--format', 'pem'],
      ['generate-key', '--bits'],
    ]) {
      expect(call(...argv)).toMatchObject({ code: 2, out: '' });
    }
  });
});
