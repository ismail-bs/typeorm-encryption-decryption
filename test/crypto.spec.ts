import fc from 'fast-check';
import { createCipheriv, createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { decodeValue, encodeValue, type ValueType } from '../src/codec';
import { generateKey, KeyRing, parseKey, parseStored } from '../src/crypto';
import { DecryptionError, EncryptionConfigError, EncryptionError } from '../src/index';

const K1 = { id: 'k1', key: Buffer.alloc(32, 1) };
const K2 = { id: 'k2', key: Buffer.alloc(32, 2) };
const search = Buffer.alloc(32, 9);
const ring = new KeyRing({ keys: [K1], searchKey: search });
const bytes = Buffer.from('sSECRET');

describe('stored format', () => {
  it('reads values made by an independent implementation of the documented format', () => {
    // Golden value: written with node:crypto only, following docs/ARCHITECTURE.md.
    const hex = createHmac('sha256', search).update('tfe1\0users.email\0sada').digest('hex');
    const hash = hex.slice(0, 32);
    const fingerprint = createHmac('sha256', search).update('tfe1 search key id').digest('hex');
    const header = `tfe1.${hash}.${fingerprint.slice(0, 8)}.k1`;
    const iv = Buffer.alloc(12, 7);
    const cipher = createCipheriv('aes-256-gcm', K1.key, iv);
    cipher.setAAD(Buffer.from(`${header}\0users.email`));
    const body = Buffer.concat([iv, cipher.update('sada'), cipher.final(), cipher.getAuthTag()]);
    const stored = `${header}.${body.toString('base64url')}`;
    // Pinned: this text must be readable by every later version.
    expect(stored).toMatchInlineSnapshot(
      `"tfe1.06820bffc2ea357b5a1af893d499aa20.b09118d1.k1.BwcHBwcHBwcHBwcH_pKOxRZt3NZmG5zFpX_eAwBvcEM"`,
    );
    expect(ring.open('users.email', stored).toString()).toBe('sada');
    expect(ring.hashes('users.email', Buffer.from('sada'))).toEqual([hash]);
  });

  it('gives new ciphertext every time, and never the plaintext', () => {
    const values = Array.from({ length: 2000 }, () => ring.seal('a', bytes));
    expect(new Set(values.map((v) => v.slice(0, 27))).size).toBe(2000); // nonces differ
    expect(values[0]).toMatch(/^tfe1\.\.\.k1\.[A-Za-z0-9_-]+$/);
    expect(values.join()).not.toContain('SECRET');
    expect(parseStored(values[0])).toEqual({ hash: '', searchKeyId: '', keyId: 'k1' });
  });

  it('round-trips any bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), fc.string({ minLength: 1 }), (data, name) => {
        const plain = Buffer.from(data);
        expect(ring.open(name, ring.seal(name, plain))).toEqual(plain);
      }),
    );
  });

  it('refuses every changed character, another column, another hash', () => {
    const hash = ring.hashes('t.c', bytes)[0];
    const stored = ring.seal('t.c', bytes, bytes);
    expect(ring.open('t.c', stored)).toEqual(bytes);
    expect(() => ring.open('t.d', stored)).toThrow(DecryptionError);
    const other = ring.hashes('t.c', Buffer.from('x'))[0];
    expect(() => ring.open('t.c', stored.replace(hash, other))).toThrow(DecryptionError);
    expect(() => ring.open('t.c', stored.replace(hash, ''))).toThrow(DecryptionError);
    for (let i = 0; i < stored.length; i++) {
      const changed = stored.slice(0, i) + (stored[i] === 'A' ? 'B' : 'A') + stored.slice(i + 1);
      expect(() => ring.open('t.c', changed)).toThrow(DecryptionError);
    }
    // base64url ignores spare bits and a lone last letter: still one text per value.
    expect(() => ring.open('t.c', `${stored}A`)).toThrow(DecryptionError);
    for (let length = 0; length < stored.length; length++) {
      expect(() => ring.open('t.c', stored.slice(0, length))).toThrow(DecryptionError);
    }
  });

  it('refuses what is not a stored value', () => {
    for (const value of [
      '',
      'ada',
      'tfe1.',
      'tfe2..k1.AAAA',
      null,
      undefined,
      5,
      {},
      'tfe1..k1.',
    ]) {
      expect(() => ring.open('t.c', value)).toThrow(DecryptionError);
    }
  });

  it('says that a value of a later format needs an update', () => {
    expect(() => ring.open('t.c', 'tfe2.x')).toThrow(/newer version/);
  });

  it('never makes a value or a search without a search key', () => {
    const bare = new KeyRing({ keys: [K1], searchKey: undefined });
    expect(() => bare.hashes('t.c', bytes)).toThrow(EncryptionConfigError);
    expect(() => bare.seal('t.c', bytes, bytes)).toThrow(/needs "searchKey"/);
  });

  it('names the missing key, and does not say more for a wrong one', () => {
    const stored = new KeyRing({ keys: [K2] }).seal('t.c', bytes);
    expect(() => ring.open('t.c', stored)).toThrow(/"k2", which is not in "keys"/);
    const wrong = new KeyRing({ keys: [{ id: 'k2', key: Buffer.alloc(32, 5) }] });
    expect(() => wrong.open('t.c', stored)).toThrow(/could not be decrypted/);
  });

  it('reads with every key and writes with the first', () => {
    const old = ring.seal('t.c', bytes);
    const both = new KeyRing({ keys: [K2, K1] });
    expect(both.open('t.c', old)).toEqual(bytes);
    expect(parseStored(both.seal('t.c', bytes))?.keyId).toBe('k2');
  });
});

describe('search hash', () => {
  it('depends on the key, the column and the value', () => {
    const [hash] = ring.hashes('t.c', bytes);
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(ring.hashes('t.c', bytes)).toEqual([hash]);
    const other = new KeyRing({ keys: [K1], searchKey: Buffer.alloc(32, 8) });
    const all = [
      hash,
      ring.hashes('t.d', bytes)[0],
      ring.hashes('t.c', Buffer.from('s'))[0],
      other.hashes('t.c', bytes)[0],
    ];
    expect(new Set(all).size).toBe(4);
  });
  it('gives one hash per search key, the new one first', () => {
    const rotating = new KeyRing({ keys: [K1], searchKey: [Buffer.alloc(32, 8), search] });
    expect(rotating.searchKeyIds).toEqual([
      expect.stringMatching(/^[0-9a-f]{8}$/),
      ring.searchKeyIds[0],
    ]);
    expect(rotating.hashes('t.c', bytes)[1]).toBe(ring.hashes('t.c', bytes)[0]);
  });
});

describe('keys', () => {
  it('accepts a Buffer, a Uint8Array, hex, base64 and base64url', () => {
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7));
    for (const form of [
      key,
      new Uint8Array(key),
      key.toString('hex'),
      key.toString('hex').toUpperCase(),
      key.toString('base64'),
      key.toString('base64').replace('=', ''),
      key.toString('base64url'),
    ]) {
      expect(parseKey(form, 'k')).toEqual(key);
    }
  });
  it('refuses weak or wrong keys without showing them', () => {
    const passphrase = 'correct-horse-battery-staple-correct-horse-'; // 43 characters
    for (const key of [
      '',
      'password',
      passphrase,
      `${'A'.repeat(42)}B`, // not the exact text of 32 bytes
      Buffer.alloc(16),
      Buffer.alloc(32), // never filled
      Buffer.alloc(33),
      undefined,
      null,
      42,
    ]) {
      expect(() => parseKey(key, 'The key "k1"')).toThrow(EncryptionConfigError);
      if (typeof key === 'string' && key) {
        expect(() => parseKey(key, 'k')).not.toThrow(key);
      }
    }
  });
  it('generates different valid keys', () => {
    const [a, b] = [generateKey(), generateKey()];
    expect(a).not.toBe(b);
    expect(parseKey(a, 'k')).toHaveLength(32);
  });
  it('refuses wrong key lists', () => {
    const make = (options: any) => () => new KeyRing(options);
    expect(make({})).toThrow(/"keys" must be a list/);
    expect(make({ keys: [] })).toThrow(EncryptionConfigError);
    expect(make({ keys: [{ key: K1.key }] })).toThrow(/"id"/);
    expect(make({ keys: [null] })).toThrow(/"id"/);
    expect(make({ keys: [{ id: 'a.b', key: K1.key }] })).toThrow(/"id"/);
    expect(make({ keys: [K1, { ...K2, id: 'k1' }] })).toThrow(/used twice/);
    expect(make({ keys: [K1, { ...K1, id: 'k3' }] })).toThrow(/same key/);
    expect(make({ keys: [K1], searchKey: K1.key })).toThrow(/same key/);
    expect(make({ keys: [K1], searchKey: [] })).toThrow(/empty list/);
    expect(make({ keys: [K1], searchKey: [search, search] })).toThrow(/same key/);
  });
  it('does not print keys', () => {
    const text = [inspect(ring, { depth: 9, showHidden: true }), JSON.stringify(ring)].join();
    expect(text).toContain('[keys hidden]');
    expect(inspect({ ...ring }, { depth: 9 })).not.toMatch(/KeyObject|Buffer/);
  });
});

describe('value types', () => {
  const same = (type: ValueType, value: unknown) =>
    decodeValue(type, encodeValue(type, value, 't.c'), 't.c');
  it('returns the value that was stored', () => {
    const text = fc.string({ unit: 'binary' });
    fc.assert(
      fc.property(text, (v) => {
        expect(same('text', v)).toBe(v);
      }),
    );
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (v) => {
        expect(same('number', v)).toBe(v === 0 ? 0 : v);
      }),
    );
    fc.assert(
      fc.property(fc.bigInt(), (v) => {
        expect(same('bigint', v)).toBe(v);
      }),
    );
    fc.assert(
      fc.property(fc.boolean(), (v) => {
        expect(same('boolean', v)).toBe(v);
      }),
    );
    fc.assert(
      fc.property(fc.date({ noInvalidDate: true }), (v) => {
        expect(same('date', v)).toEqual(v);
      }),
    );
    fc.assert(
      fc.property(fc.uint8Array(), (v) => {
        expect(same('bytes', v)).toEqual(Buffer.from(v));
      }),
    );
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(same('json', v)).toEqual(JSON.parse(JSON.stringify(v)));
      }),
    );
  });
  it('refuses a value of another type, and names only the type', () => {
    const loop: any = {};
    loop.self = loop;
    const wrong: [ValueType, unknown][] = [
      ['text', 42],
      ['text', new String('SECRET')],
      ['text', null],
      ['number', '42'],
      ['number', NaN],
      ['number', Infinity],
      ['number', 1n],
      ['boolean', 1],
      ['bigint', 1],
      ['date', new Date(NaN)],
      ['date', '2026-01-01'],
      ['bytes', 'SECRET'],
      ['json', undefined],
      ['json', () => 1],
      ['json', loop],
      ['json', { a: 1n }],
    ];
    for (const [type, value] of wrong) {
      expect(() => encodeValue(type, value, 't.c')).toThrow(EncryptionError);
      expect(() => encodeValue(type, value, 't.c')).not.toThrow(/SECRET/);
    }
  });
  it('refuses text that is not valid Unicode', () => {
    // UTF-8 cannot hold half a surrogate pair: it would come back changed.
    expect(() => encodeValue('text', 'a\ud800b', 't.c')).toThrow(EncryptionError);
  });
  it('says when the column type was changed', () => {
    const stored = encodeValue('number', 5, 't.c');
    expect(() => decodeValue('text', stored, 't.c')).toThrow(/another type/);
    expect(() => decodeValue('text', Buffer.alloc(0), 't.c')).toThrow(DecryptionError);
  });
});
