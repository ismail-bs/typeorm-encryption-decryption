/**
 * Stored values of the first release. Every later version must read and find
 * them. Never change golden.json to make this test pass.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EncryptedColumn, type ColumnSpec } from '../src/columns';
import { decodeValue, encodeValue, type ValueType } from '../src/codec';
import { KeyRing } from '../src/crypto';

interface Golden {
  type: ValueType;
  context: string;
  /** The value: JSON, base64 for bytes, text for bigint and date. */
  value: unknown;
  normalized?: string;
  keyId: string;
  searchable: boolean;
  stored: string;
}
const golden: { keys: Record<string, number>; searchKey: number; values: Golden[] } = JSON.parse(
  readFileSync(new URL('./fixtures/golden.json', import.meta.url), 'utf8'),
);
const key = (byte: number): Buffer => Buffer.alloc(32, byte);
const ring = new KeyRing({
  keys: Object.entries(golden.keys).map(([id, byte]) => ({ id, key: key(byte) })),
  searchKey: key(golden.searchKey),
});
const real = ({ type, value }: Golden): unknown => {
  if (type === 'bigint') return BigInt(value as string);
  if (type === 'date') return new Date(value as string);
  if (type === 'bytes') return Buffer.from(value as string, 'base64');
  return value;
};

describe('stored values of version 1.0.0', () => {
  it.each(golden.values)('$type in $context ($keyId)', (entry) => {
    const { type, context, stored, searchable } = entry;
    const value = real(entry);
    expect(decodeValue(type, ring.open(context, stored), context)).toEqual(value);
    if (!searchable) return;
    // Found by the hash that this version makes: the first 38 characters.
    const spec: ColumnSpec = {
      type,
      searchable: true,
      unique: false,
      ring: () => ring,
      ...(entry.normalized === undefined ? {} : { normalize: (text: any) => text.toLowerCase() }),
    } as ColumnSpec;
    const column = new EncryptedColumn(spec, context, 'c', 'cHash');
    expect(column.hashes(encodeValue(type, value, context))).toEqual([stored.slice(0, 38)]);
  });

  it('can be read without this package, by the code in docs/ARCHITECTURE.md', async () => {
    const docs = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
    const code = /```js\n([\s\S]*?)```/.exec(docs)?.[1] ?? '';
    const url = `data:text/javascript,${encodeURIComponent(`${code}\nexport { decryptStored };`)}`;
    const { decryptStored } = await import(/* @vite-ignore */ url);
    for (const entry of golden.values) {
      if (entry.type === 'bytes') continue;
      const { stored, context, keyId, value, type } = entry;
      const [, text] = decryptStored(stored, key(golden.keys[keyId]), context);
      const expected = { json: JSON.stringify(value), boolean: value ? '1' : '0' } as any;
      expect(text).toBe(expected[type] ?? String(value));
    }
  });
});
