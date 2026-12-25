/**
 * Encrypted columns: how one value becomes what is stored, and back.
 *
 * Responsibility: hold the settings of a column, and turn values into sealed
 * values, stored text and search hashes.
 * Depends on: `crypto.ts`, `codec.ts`, `errors.ts`. Used by: `encryption.ts`
 * (makes the settings), `protect.ts` (binds them to a table), `guard.ts`
 * (writes and searches), `maintenance.ts`.
 *
 * TypeORM knows one place to change a value: the transformer of a column. That
 * alone is not safe. TypeORM also calls it for `Like` and `MoreThan`, and a
 * condition written as text never reaches it. So the transformer does not
 * return the stored text. It returns a `SealedValue`, an object that no driver
 * accepts, and only the guard replaces it, after it understood the statement.
 * A path that the guard does not see is then an error, not a leak.
 */
import type { ValueTransformer } from 'typeorm';
import { decodeValue, encodeValue, type ValueType } from './codec';
import { parseStored, PREFIX, type KeyRing } from './crypto';
import { EncryptionConfigError, EncryptionError, UnsupportedQueryError } from './errors';

/** What the application asked for, before it is known which table the column is in. */
export interface ColumnSpec {
  type: ValueType;
  searchable: boolean;
  unique: boolean;
  /** `false`: the application wants an exact search and says so. */
  normalize?: ((value: any) => unknown) | false;
  context?: string;
  ring: () => KeyRing;
}

const SPEC = Symbol.for('typeorm-encryption-decryption/column/1');

/**
 * The transformer that TypeORM gets from the decorator. It only refuses: every
 * data source that is protected replaces it by an `EncryptedColumn` of its own.
 * So a data source without `protect()` cannot read or write the column.
 */
export class UnprotectedColumn implements ValueTransformer {
  readonly [SPEC]: ColumnSpec;

  constructor(spec: ColumnSpec) {
    this[SPEC] = spec;
  }

  to(value: unknown): unknown {
    return value === null || value === undefined ? value : unprotected();
  }

  from(value: unknown): unknown {
    return value === null || value === undefined ? value : unprotected();
  }
}

function unprotected(): never {
  throw new EncryptionConfigError(
    'An encrypted column was used by a DataSource that is not protected. Wrap it before ' +
      'initialize(): enc.protect(new DataSource({ ... })).',
  );
}

/** The settings of a column made by this package, also by its other build (import and require). */
export function specOf(transformer: unknown): ColumnSpec | undefined {
  return transformer !== null && typeof transformer === 'object'
    ? (transformer as any)[SPEC]
    : undefined;
}

/**
 * A value on its way to the database. Only the transformer makes one, so text
 * that somebody read from the database and sends back can never pass for one.
 *
 * It is not encrypted yet. TypeORM can use one object for several rows, and
 * two rows with the same ciphertext would show that they are equal: the guard
 * encrypts once for every place in a statement.
 */
export class SealedValue {
  readonly #column: EncryptedColumn;
  readonly #plain: Buffer;

  constructor(column: EncryptedColumn, plain: Buffer) {
    this.#column = column;
    this.#plain = plain;
    Object.freeze(this);
  }

  static is(value: unknown): value is SealedValue {
    return typeof value === 'object' && value !== null && #plain in value;
  }

  static column(value: SealedValue): EncryptedColumn {
    return value.#column;
  }

  static plain(value: SealedValue): Buffer {
    return value.#plain;
  }

  // The drivers' own hooks for objects (pg, and mysql2 through sqlstring).
  // Without them they would store the text "[encrypted value]".
  toPostgres(): never {
    return this.toSqlString();
  }

  toSqlString(): never {
    throw new UnsupportedQueryError(
      'An encrypted value reached the database driver without being checked. Use the DataSource ' +
        'that enc.protect() returned.',
    );
  }

  toString(): string {
    return '[encrypted value]';
  }

  toJSON(): string {
    return '[encrypted value]';
  }
}

const isFindOperator = (value: any): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (value['@instanceof'] === Symbol.for('FindOperator') ||
    value['@instanceof'] === Symbol.for('EqualOperator'));

/** An encrypted column of one table of one data source. */
export class EncryptedColumn implements ValueTransformer {
  /** The database has been asked, and it fills the hash column as it should. */
  verified = false;
  /** Whether the table was checked for values without a hash. */
  looked = false;
  /** NOT NULL in the database. */
  required = false;
  private last?: SealedValue;

  constructor(
    readonly spec: ColumnSpec,
    /** What values are bound to: `users.email`. */
    readonly context: string,
    /** The name in the database. */
    readonly name: string,
    /** The name of the column that the database fills with the search hash. */
    readonly hashColumn: string | undefined,
  ) {}

  /** Called by TypeORM with a value for a query. */
  to(value: any): unknown {
    if (value === null || value === undefined) return value;
    if (isFindOperator(value)) {
      // TypeORM 0.3 passes the operator itself in update() and delete().
      // Encrypted as a whole, `Not(In([...]))` would match nothing.
      value.transformValue(this);
      return value;
    }
    // Any([...]) hands over its list as one value. A list that somebody tries to
    // save is refused by the guard, which writes only single values.
    if (Array.isArray(value) && this.spec.type !== 'json') return value.map((one) => this.to(one));
    let plain: Buffer;
    if (SealedValue.is(value)) {
      // TypeORM changes the operators it is given. The same In([...]) used for
      // a second column arrives with the values of the first.
      const owner = SealedValue.column(value);
      if (owner === this) return value;
      plain = this.encode(decodeValue(owner.spec.type, SealedValue.plain(value), owner.context));
    } else {
      plain = this.encode(value);
    }
    // save() compares to(old value) with to(new value) by identity to see what
    // changed, one directly after the other. Without this, every save would
    // write every encrypted column again.
    if (this.last && SealedValue.plain(this.last).equals(plain)) return this.last;
    const sealed = new SealedValue(this, plain);
    if (!this.last) queueMicrotask(() => (this.last = undefined)); // do not keep readable values
    this.last = sealed;
    return sealed;
  }

  /** Called by TypeORM with what the database returned. */
  from(stored: unknown): unknown {
    if (stored === null || stored === undefined) return stored;
    const ring = this.spec.ring();
    const value = decodeValue(this.spec.type, ring.open(this.context, stored), this.context);
    if (this.spec.searchable) this.warnAboutSearchKey(ring, stored);
    return value;
  }

  encode(value: unknown): Buffer {
    return encodeValue(this.spec.type, value, this.context);
  }

  /** The text to store. Different at every call. */
  seal(plain: Buffer): string {
    return this.spec
      .ring()
      .seal(this.context, plain, this.spec.searchable ? this.searchText(plain) : undefined);
  }

  /** What the hash column contains for this value: one text per search key. */
  hashes(plain: Buffer): string[] {
    const hashes = this.spec.ring().hashes(this.context, this.searchText(plain));
    return hashes.map((hash) => `${PREFIX}${hash}.`);
  }

  private searchText(plain: Buffer): Buffer {
    const { normalize, type } = this.spec;
    if (!normalize) return plain;
    let normalized: unknown;
    try {
      // A copy: a function that changes its argument must not change what is stored.
      normalized = normalize(decodeValue(type, plain, this.context));
    } catch {
      // Not passed on, also not as "cause": errors of JavaScript quote the
      // value ("Cannot convert ... to a BigInt") and would take it to the logs.
      throw new EncryptionError(`The "normalize" function of ${this.context} failed for a value.`);
    }
    return this.encode(normalized);
  }

  /**
   * A value with a hash of an unknown search key, or without a hash, is never
   * found. The value itself is fine, so reading goes on, but nobody should have
   * to discover it from searches that find nothing.
   */
  private warnAboutSearchKey(ring: KeyRing, stored: unknown): void {
    const id = parseStored(stored)?.searchKeyId;
    if (id !== undefined && ring.searchKeyIds.includes(id)) return;
    if (id) this.warnAboutOtherSearchKey();
    else this.warnAboutMissingHash();
  }

  /** Values whose hash was made with a search key that is not in use. */
  warnAboutOtherSearchKey(): void {
    if (!isFirst('TFE_KEY002', this.context)) return;
    process.emitWarning(
      `typeorm-encryption-decryption: ${this.context} holds values whose search hash was made with ` +
        'another search key than the ones in use, so searches do not find them. Is "searchKey" ' +
        'right? If it was changed on purpose, run reencrypt().',
      { type: 'Warning', code: 'TFE_KEY002' },
    );
  }

  /** Values that were stored before the column was searchable. */
  warnAboutMissingHash(): void {
    if (!isFirst('TFE_KEY005', this.context)) return;
    process.emitWarning(
      `typeorm-encryption-decryption: ${this.context} holds values that were stored before it was ` +
        'searchable, so searches do not find them, and "unique" does not see them. Run reencrypt().',
      { type: 'Warning', code: 'TFE_KEY005' },
    );
  }
}

const warned = new Set<string>();

/** Every warning once per column, but one kind does not hide another. */
function isFirst(code: string, context: string): boolean {
  const name = `${code} ${context}`;
  const isNew = !warned.has(name);
  warned.add(name);
  return isNew;
}
