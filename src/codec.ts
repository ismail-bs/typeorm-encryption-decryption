/**
 * Value types of encrypted columns.
 *
 * Responsibility: check that a value has the type of its column, and turn it
 * into bytes and back. The first byte names the type, so a column whose type
 * was changed fails clearly instead of returning something else.
 * Depends on: `errors.ts`. Used by: `columns.ts`.
 *
 * Why types are strict: the search hash of the text "42" differs from that of
 * the number 42. Accepting both would make a search silently miss rows.
 */
import { DecryptionError, EncryptionError } from './errors';

/** The type of an encrypted column. */
export type ValueType = 'text' | 'number' | 'boolean' | 'bigint' | 'date' | 'json' | 'bytes';

interface Codec {
  tag: string;
  /** What the application must pass, for messages. */
  expects: string;
  /** The value as text or bytes, or undefined if the column does not take it. */
  encode(value: any): string | Uint8Array | undefined;
  decode(body: Buffer): unknown;
}

const LONE_SURROGATE = /\p{Surrogate}/u;

const json = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined; // contains itself, or a bigint
  }
};

const CODECS: Record<ValueType, Codec> = {
  text: {
    tag: 's',
    expects: 'a string (valid Unicode)',
    // Half of a surrogate pair cannot be written as UTF-8. It would come back
    // as another character, and two different values would get one hash.
    encode: (value) =>
      typeof value === 'string' && !LONE_SURROGATE.test(value) ? value : undefined,
    decode: (body) => body.toString('utf8'),
  },
  number: {
    tag: 'n',
    expects: 'a finite number',
    // -0 is stored as 0: databases treat them as equal, so a search must too.
    encode: (value) => (Number.isFinite(value) ? String(value === 0 ? 0 : value) : undefined),
    decode: (body) => Number(body.toString('utf8')),
  },
  boolean: {
    tag: 'b',
    expects: 'a boolean',
    encode: (value) => (typeof value === 'boolean' ? (value ? '1' : '0') : undefined),
    decode: (body) => body[0] === 0x31,
  },
  bigint: {
    tag: 'i',
    expects: 'a bigint',
    encode: (value) => (typeof value === 'bigint' ? value.toString() : undefined),
    decode: (body) => BigInt(body.toString('utf8')),
  },
  date: {
    tag: 'd',
    expects: 'a valid Date',
    encode: (value) =>
      value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : undefined,
    decode: (body) => new Date(body.toString('utf8')),
  },
  json: {
    tag: 'j',
    expects: 'a value that can be written as JSON',
    encode: json,
    decode: (body) => JSON.parse(body.toString('utf8')),
  },
  bytes: {
    tag: 'B',
    expects: 'a Buffer or Uint8Array',
    encode: (value) => (value instanceof Uint8Array ? value : undefined),
    decode: (body) => Buffer.from(body),
  },
};

/** Value to bytes. Throws if the value does not have the type of the column. */
export function encodeValue(type: ValueType, value: unknown, context: string): Buffer {
  const codec = CODECS[type];
  const body = codec.encode(value);
  if (body === undefined) {
    // Names the type only: the value itself must not reach a log.
    const got = value === null ? 'null' : value instanceof Date ? 'this Date' : typeof value;
    throw new EncryptionError(`${context} needs ${codec.expects}, but got ${got}.`);
  }
  return Buffer.concat([Buffer.from(codec.tag), Buffer.from(body as Uint8Array)]);
}

/** Bytes to value. */
export function decodeValue(type: ValueType, bytes: Buffer, context: string): unknown {
  const codec = CODECS[type];
  if (bytes.length === 0 || String.fromCharCode(bytes[0]) !== codec.tag) {
    throw new DecryptionError(
      `A value in ${context} was stored with another type than "${type}". Was the column type changed?`,
    );
  }
  return codec.decode(bytes.subarray(1));
}
