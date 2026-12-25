/**
 * Encryption, the stored format and the search hash.
 *
 * Responsibility: turn bytes into the stored text and back, and make search
 * hashes. Knows nothing about TypeORM or SQL.
 * Depends on: `node:crypto`, `errors.ts`. Used by: `keys.ts`, `columns.ts`,
 * `maintenance.ts`.
 *
 * Stored format (version 1), one text:
 *
 *   `tfe1.HASH.SEARCHKEYID.KEYID.BODY`
 *
 * - HASH is the search hash, 32 hex digits: always the same length, because the
 *   database cuts it out of the value to fill the hash column
 *   (`left(email, 38)`). SEARCHKEYID is a fingerprint
 *   of the key that made it (8 hex digits). Both are empty in a column that
 *   cannot be searched. The fingerprint is there because a hash alone does not
 *   show that it was made with another key: searches would just find nothing.
 * - BODY is base64url of nonce, ciphertext and tag.
 * - AES-256-GCM, 12-byte random nonce, 16-byte tag.
 * - Everything before the last dot, plus the column's context (`users.email`),
 *   is authenticated. A value copied to another column, or a hash changed in
 *   the database, therefore fails to decrypt instead of being accepted.
 *
 * Not prevented, by design of the format: someone who can write to the
 * database can copy a value to another row of the same column, or put back an
 * old one; the length of a value is visible. NIST SP 800-38D allows 2^32
 * values per key with random nonces: rotate the key before that.
 *
 * Adapted from drizzle-encryption-decryption (same author, MIT).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createSecretKey,
  randomBytes,
  randomFillSync,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { startupSnapshot } from 'node:v8';
import { DecryptionError, EncryptionConfigError } from './errors';

export const MISSING_SEARCH_KEY =
  'A searchable column needs "searchKey": 32 random bytes, different from the encryption keys. ' +
  'Is the environment variable set?';

/** Start of every stored value. A new format version gets a new prefix. */
export const PREFIX = 'tfe1.';
/** Length of `tfe1.HASH.`, what the database copies into the hash column. */
export const HASH_COLUMN_LENGTH = 38;
const HASH_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
// New ids. The hash column of a value without a hash is `tfe1...ID.` and what
// fits of the random body: with a long id, UNIQUE would see duplicates that are none.
const KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;
// Reads longer ids than KEY_ID allows, in case a later version allows them.
// The body is checked apart: one expression over the whole value overflows the
// stack of JavaScript's regex engine at about 4 MB; one simple class does not.
const HEADER = /^tfe1[.](?:([0-9a-f]{32})[.]([0-9a-f]{8})|[.])[.]([A-Za-z0-9_-]{1,32})[.]$/;
const BODY = /^[A-Za-z0-9_-]+$/;

/**
 * One encryption key.
 *
 * @since 1.0.0
 */
export interface KeyInput {
  /**
   * Short name stored with every value, for example `k1` or `2026-12`: 1 to
   * 16 letters, digits, `_` or `-`. Readers use it to pick the key, so never
   * reuse an id for a different key.
   */
  id: string;
  /**
   * 32 random bytes: a Buffer, 64 hex characters, or base64 (as
   * {@link generateKey} returns). Not a passphrase.
   */
  key: Buffer | string;
}

/**
 * The key of the search hashes, or a list while it is being changed: the
 * first one makes new hashes, searches look for the hashes of all of them.
 * Every running process must know a key before one of them makes hashes with
 * it. So change it in steps, each deployed everywhere before the next:
 * `[old, new]`, then `[new, old]`, then run `reencrypt()`, then `new`.
 *
 * @since 1.0.0
 */
export type SearchKeyInput = Buffer | string | (Buffer | string)[];

// Random nonces are drawn in blocks, which is faster than one call per value.
// A GCM nonce must never repeat under one key, so the pool belongs to one
// process: it is refilled when the process id changes, and emptied when a V8
// startup snapshot is built, because every process started from the snapshot
// would otherwise begin with the same pool.
const POOL_SIZE = NONCE_LENGTH * 512;
const pool = Buffer.allocUnsafeSlow(POOL_SIZE);
let poolOffset = POOL_SIZE;
let poolPid = -1;

/* v8 ignore next 7 -- only runs in `node --build-snapshot` */
if (startupSnapshot?.isBuildingSnapshot?.()) {
  startupSnapshot.addSerializeCallback(() => {
    pool.fill(0);
    poolOffset = POOL_SIZE;
    poolPid = -1;
  });
}

function nonce(): Buffer {
  if (poolOffset >= POOL_SIZE || poolPid !== process.pid) {
    randomFillSync(pool);
    poolOffset = 0;
    poolPid = process.pid;
  }
  const out = Buffer.allocUnsafe(NONCE_LENGTH);
  pool.copy(out, 0, poolOffset, poolOffset + NONCE_LENGTH);
  poolOffset += NONCE_LENGTH;
  return out;
}

/** Turns a key given in the options into 32 bytes, or explains what is wrong. */
export function parseKey(key: unknown, label: string): Buffer {
  let bytes: Buffer | undefined;
  if (Buffer.isBuffer(key)) {
    bytes = Buffer.from(key); // a copy: the caller may wipe its buffer
  } else if (key instanceof Uint8Array) {
    bytes = Buffer.from(key);
  } else if (typeof key === 'string') {
    if (/^[0-9a-fA-F]{64}$/.test(key)) {
      bytes = Buffer.from(key, 'hex');
    } else if (/^[A-Za-z0-9+/]{43}=?$/.test(key) || /^[A-Za-z0-9_-]{43}$/.test(key)) {
      const decoded = Buffer.from(key, 'base64');
      // Only the exact text of 32 bytes: a 43-character passphrase that
      // happens to use base64 letters must not become a weak key.
      const exact = [
        decoded.toString('base64'),
        decoded.toString('base64').replace(/=$/, ''),
        decoded.toString('base64url'),
      ];
      if (exact.includes(key)) bytes = decoded;
    }
  }
  if (bytes?.length !== KEY_LENGTH) {
    throw new EncryptionConfigError(
      `${label} must be 32 random bytes: a Buffer, 64 hex characters, or base64. ` +
        'Create one with generateKey() or "npx typeorm-encryption-decryption generate-key".',
    );
  }
  if (bytes.every((byte) => byte === 0)) {
    throw new EncryptionConfigError(`${label} is all zeros: a buffer that was never filled?`);
  }
  // Random bytes are all printable once in 10^13 keys: this is typed text,
  // such as Buffer.from('a passphrase of 32 characters...').
  if (bytes.every((byte) => byte >= 0x20 && byte < 0x7f)) {
    throw new EncryptionConfigError(
      `${label} is readable text, not 32 random bytes. Create one with generateKey().`,
    );
  }
  return bytes;
}

/**
 * Returns a new random 32-byte key as base64, for `keys` or `searchKey`.
 * Store it in a secret manager or an environment variable, never in code.
 *
 * @returns 44 characters of base64.
 * @example
 * ```ts
 * import { generateKey } from 'typeorm-encryption-decryption';
 *
 * const key = generateKey(); // store it, do not log it
 * ```
 * @since 1.0.0
 */
export function generateKey(): string {
  return randomBytes(KEY_LENGTH).toString('base64');
}

/**
 * Makes instances print without their keys in `console.log`, loggers and
 * `JSON.stringify`, and moves the given fields out of the object into a
 * WeakMap, so spreading an instance into a log entry cannot copy the keys.
 */
export function hideKeys(target: { prototype: object }, name: string, fields: string[]): void {
  const text = `${name} { [keys hidden] }`;
  Object.defineProperty(target.prototype, Symbol.for('nodejs.util.inspect.custom'), {
    value: () => text,
  });
  Object.defineProperty(target.prototype, 'toJSON', { value: () => text });
  for (const field of fields) {
    const values = new WeakMap<object, unknown>();
    Object.defineProperty(target.prototype, field, {
      get(this: object) {
        return values.get(this);
      },
      set(this: object, value: unknown) {
        values.set(this, value);
      },
    });
  }
}

/** The parts of a stored value that can be read without a key. */
export interface StoredParts {
  hash: string;
  searchKeyId: string;
  keyId: string;
}

/** Splits a stored value, or returns undefined if it is not one. */
export function parseStored(stored: unknown): StoredParts | undefined {
  if (typeof stored !== 'string') return undefined;
  const end = stored.lastIndexOf('.') + 1;
  const match = stored.length - end >= 38 ? HEADER.exec(stored.slice(0, end)) : null;
  return match && BODY.test(stored.slice(end))
    ? { hash: match[1] ?? '', searchKeyId: match[2] ?? '', keyId: match[3] }
    : undefined;
}

/** The keys in use: the first one encrypts, all of them decrypt. */
export class KeyRing {
  declare private keys: Map<string, KeyObject>;
  declare private searchKeys: KeyObject[];
  readonly primaryId: string;
  /** Fingerprints of the search keys, that of new hashes first. */
  readonly searchKeyIds: readonly string[];

  constructor(options: { keys: KeyInput[]; searchKey?: SearchKeyInput }) {
    const { keys, searchKey } = options;
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new EncryptionConfigError(
        '"keys" must be a list with at least one { id, key }. The first one encrypts.',
      );
    }
    const seen: Buffer[] = [];
    const add = (bytes: Buffer, label: string): KeyObject => {
      // One key for two purposes would tie the search hashes to the
      // encryption: a leak of one would be a leak of both.
      if (seen.some((other) => timingSafeEqual(other, bytes))) {
        throw new EncryptionConfigError(`${label} is the same key as another one. Use a new key.`);
      }
      seen.push(bytes);
      return createSecretKey(bytes);
    };
    this.keys = new Map();
    for (const input of keys) {
      if (typeof input?.id !== 'string' || !KEY_ID.test(input.id)) {
        throw new EncryptionConfigError(
          'Every key needs an "id" of 1 to 16 letters, digits, "_" or "-".',
        );
      }
      if (this.keys.has(input.id)) {
        throw new EncryptionConfigError(`The key id "${input.id}" is used twice.`);
      }
      const label = `The key "${input.id}"`;
      this.keys.set(input.id, add(parseKey(input.key, label), label));
    }
    this.primaryId = keys[0].id;
    const list = searchKey === undefined ? [] : Array.isArray(searchKey) ? searchKey : [searchKey];
    if (Array.isArray(searchKey) && list.length === 0) {
      throw new EncryptionConfigError('"searchKey" must not be an empty list.');
    }
    this.searchKeys = list.map((key, index) => {
      const label = list.length === 1 ? '"searchKey"' : `"searchKey[${index}]"`;
      return add(parseKey(key, label), label);
    });
    this.searchKeyIds = this.searchKeys.map((key) =>
      createHmac('sha256', key).update('tfe1 search key id').digest('hex').slice(0, 8),
    );
  }

  /** The id of a key that was seen with other bytes before, if any. */
  conflictWith(known: Map<string, string>): string | undefined {
    for (const [id, print] of this.fingerprints()) {
      if ((known.get(id) ?? print) !== print) return id;
    }
    return undefined;
  }

  /** A fingerprint per key id: tells keys apart after they are gone, and opens nothing. */
  fingerprints(): Map<string, string> {
    const print = (key: KeyObject): string =>
      createHmac('sha256', key).update('tfe1 key fingerprint').digest('hex');
    return new Map([...this.keys].map(([id, key]) => [id, print(key)]));
  }

  /** Encrypts bytes for a column. `searchText` is what to hash, in columns that can be searched. */
  seal(context: string, plaintext: Buffer, searchText?: Buffer): string {
    const search = searchText
      ? `${this.hashes(context, searchText)[0]}.${this.searchKeyIds[0]}`
      : '.';
    const header = `${PREFIX}${search}.${this.primaryId}`;
    const iv = nonce();
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.primaryId) as KeyObject, iv, {
      authTagLength: TAG_LENGTH,
    });
    cipher.setAAD(aad(header, context));
    const body = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return `${header}.${body.toString('base64url')}`;
  }

  /** Decrypts a stored value of a column. */
  open(context: string, stored: unknown): Buffer {
    const parts = parseStored(stored);
    if (!parts) {
      if (typeof stored === 'string' && /^tfe([2-9]|1[0-9])[.]/.test(stored)) {
        throw new DecryptionError(
          `A value in ${context} was written by a newer version of typeorm-encryption-decryption. Update the package.`,
        );
      }
      throw new DecryptionError(
        `A value in ${context} is not encrypted by this package. Was it written without it?`,
      );
    }
    const key = this.keys.get(parts.keyId);
    if (!key) {
      throw new DecryptionError(
        `A value in ${context} was encrypted with the key "${parts.keyId}", which is not in "keys".`,
      );
    }
    const whole = split(stored as string);
    const opened = whole && decrypt(key, context, whole);
    if (opened) return opened;
    // The reason is not passed on: it says nothing useful, and telling
    // failures apart could help someone who tampers with values.
    throw new DecryptionError(
      `A value in ${context} could not be decrypted: it was changed, copied from another column, ` +
        `or the key "${parts.keyId}" is not the one that encrypted it. If the table, its schema or ` +
        'the column has a new name, set the option "context" to the old one.',
    );
  }

  /**
   * The search hashes of a value, one per search key, that of new values
   * first: 128 bits of HMAC-SHA-256 as 32 hex digits.
   */
  hashes(context: string, plaintext: Buffer): string[] {
    // Never an empty list: a value stored without a hash cannot be found, and
    // a search without one would find nothing.
    if (this.searchKeys.length === 0) throw new EncryptionConfigError(MISSING_SEARCH_KEY);
    return this.searchKeys.map((key) =>
      createHmac('sha256', key)
        .update(`tfe1\0${context}\0`)
        .update(plaintext)
        .digest('hex')
        .slice(0, HASH_LENGTH),
    );
  }
}

/** A stored text of the right form in two parts; "body" is nonce, ciphertext and tag. */
function split(stored: string): { header: string; body: Buffer } | undefined {
  const dot = stored.lastIndexOf('.');
  const text = stored.slice(dot + 1);
  const body = Buffer.from(text, 'base64url');
  // One text per value: base64url has spare bits that decoding ignores.
  return body.toString('base64url') === text ? { header: stored.slice(0, dot), body } : undefined;
}

/** The content, or undefined if this key and column do not open it. */
function decrypt(
  key: KeyObject,
  context: string,
  { header, body }: { header: string; body: Buffer },
): Buffer | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, NONCE_LENGTH), {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAAD(aad(header, context));
    decipher.setAuthTag(body.subarray(-TAG_LENGTH));
    return Buffer.concat([
      decipher.update(body.subarray(NONCE_LENGTH, -TAG_LENGTH)),
      decipher.final(), // throws if anything was changed
    ]);
  } catch {
    return undefined;
  }
}

// "\0" cannot be part of the header or the context, so two different pairs
// never give the same bytes.
const aad = (header: string, context: string): Buffer => Buffer.from(`${header}\0${context}`);

hideKeys(KeyRing, 'KeyRing', ['keys', 'searchKeys']);
