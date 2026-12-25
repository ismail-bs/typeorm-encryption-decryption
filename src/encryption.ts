/**
 * The public way to use the package: `createEncryption()`.
 *
 * Responsibility: check the options, hold the keys, and give the decorator for
 * encrypted columns and `protect()`.
 * Depends on: `columns.ts`, `protect.ts`, `crypto.ts`, `keys.ts`, typeorm.
 * Used by: applications, through `index.ts`.
 */
import { Column, Index, type DataSource } from 'typeorm';
import type { ValueType } from './codec';
import { UnprotectedColumn, type ColumnSpec } from './columns';
import {
  HASH_COLUMN_LENGTH,
  KeyRing,
  MISSING_SEARCH_KEY,
  type KeyInput,
  type SearchKeyInput,
} from './crypto';
import { EncryptionConfigError } from './errors';
import { isKeyProvider, type KeyProvider } from './keys';
import { HASH_OF, hashProperty, protect } from './protect';

/**
 * Options of {@link createEncryption}: `keys` (and `searchKey`), or a
 * `keyProvider` that loads them at run time.
 *
 * @since 1.0.0
 */
export interface EncryptionOptions {
  /**
   * The encryption keys. The first one encrypts new values, all of them
   * decrypt. Pass a function to read them only when the first value is
   * encrypted or decrypted, so commands that only need the entities
   * (`migration:generate`) need no keys.
   */
  keys?: KeyInput[] | (() => KeyInput[]);
  /**
   * Key of the search hashes, needed for searchable columns. It must differ
   * from the encryption keys. A list while it is being changed, see
   * {@link SearchKeyInput}. Can be a function, like `keys`.
   */
  searchKey?: SearchKeyInput | (() => SearchKeyInput);
  /** Loads the keys at run time, instead of `keys` and `searchKey`. */
  keyProvider?: KeyProvider;
}

/**
 * Options of one encrypted column. `name`, `nullable`, `select`, `insert`,
 * `update` and `comment` are the ones of TypeORM.
 *
 * @since 1.0.0
 */
export interface EncryptedColumnOptions {
  /**
   * What the property holds. Default: taken from the TypeScript type
   * (`string`, `number`, `boolean`, `bigint`, `Date`, `Buffer`), which needs
   * the compiler option `emitDecoratorMetadata`; `text` if that says nothing,
   * as for `string | null`. Write it for all others, and for objects and lists:
   * `json`. A value of another type is an error, never a changed value.
   */
  type?: 'text' | 'number' | 'boolean' | 'bigint' | 'date' | 'bytes' | 'json';
  /**
   * Allow exact-match search (`{ email }`, `Equal`, `Not`, `In`, `Any`). A
   * second, indexed column holds a keyed hash. Anyone who can read the table
   * then sees which rows have the same value, so do not use it for values with
   * few possibilities, such as a gender or a yes/no. Default: `false`.
   */
  searchable?: boolean;
  /** Refuse a second row with the same value. Includes `searchable`. Default: `false`. */
  unique?: boolean;
  /**
   * Changes a value before it is hashed for search and `unique`, for example
   * `(email) => email.trim().toLowerCase()` to ignore case. The stored value
   * itself is not changed. It must always give the same result for the same
   * value; run `reencrypt()` after changing it. An error that it throws is
   * replaced by one without details, because it could contain the value.
   *
   * `false` compares exactly, which is also the default. On MySQL and MariaDB,
   * a searchable text column must have one of the two: these databases ignore
   * upper and lower case in ordinary columns, so exact would be a surprise.
   */
  normalize?: ((value: any) => unknown) | false;
  /**
   * The name the value is bound to. Default: the table and column name
   * (`users.email`, with the schema or database name first if `@Entity()` has
   * one). A value only decrypts under the name it was written with, so set this
   * to the old name before you rename a table or column that holds data. (A dot
   * or backslash inside a name is written with a backslash before it.)
   */
  context?: string;
  /**
   * Name in the database. The hash column is then called `<name>_hash`.
   * Default: from the naming strategy, for `email` and `emailHash`.
   */
  name?: string;
  /** Allow `null`, which is stored as NULL. Default: `false`. */
  nullable?: boolean;
  /** Read it by default in `find()`. Default: `true`. */
  select?: boolean;
  /** Written by `insert()` and the first `save()`. Default: `true`. */
  insert?: boolean;
  /** Written by `update()` and later `save()`. Default: `true`. */
  update?: boolean;
  /** Comment of the column in the database. */
  comment?: string;
}

/**
 * Encrypted columns with one set of keys. Made by {@link createEncryption}.
 *
 * @since 1.0.0
 */
export interface Encryption {
  /**
   * Decorator for an encrypted property, instead of `@Column()`.
   *
   * The length of a value stays visible in the database, and a value is bound
   * to its column, not to its row: see docs/SECURITY-MODEL.md.
   */
  Column(options?: EncryptedColumnOptions): PropertyDecorator;
  /**
   * Makes a data source encrypt, decrypt and check every statement. Call it
   * before `initialize()`. Returns the same data source. Without it, encrypted
   * columns cannot be read or written.
   *
   * It covers the encrypted columns of every {@link createEncryption}, so one
   * call per data source is enough.
   */
  protect<T extends DataSource>(dataSource: T): T;
}

const KNOWN_OPTIONS = new Set(['keys', 'searchKey', 'keyProvider']);
const KNOWN_COLUMN_OPTIONS = new Set(
  'type searchable unique normalize context name nullable select insert update comment'.split(' '),
);
const TYPES = new Set(['text', 'number', 'boolean', 'bigint', 'date', 'bytes', 'json']);

/**
 * Creates the decorator for encrypted columns. Call it once, in a file that
 * your entities import.
 *
 * @param options - The keys, see {@link EncryptionOptions}.
 * @returns The decorator and `protect()`, see {@link Encryption}.
 * @throws {@link EncryptionConfigError} (`ERR_TFE_CONFIG`) for missing or
 * repeated keys, and keys that are not 32 bytes. Keys passed as a function are
 * checked at first use.
 * @example
 * ```ts
 * import { createEncryption } from 'typeorm-encryption-decryption';
 * import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';
 *
 * const enc = createEncryption({
 *   keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
 *   searchKey: () => process.env.SEARCH_KEY!,
 * });
 *
 * @Entity('users')
 * export class User {
 *   @PrimaryGeneratedColumn()
 *   id: number;
 *
 *   @enc.Column({ unique: true, normalize: (email) => email.trim().toLowerCase() })
 *   email: string;
 * }
 *
 * export const dataSource = enc.protect(
 *   new DataSource({ type: 'postgres', url: process.env.DATABASE_URL, entities: [User] }),
 * );
 * ```
 * @since 1.0.0
 */
export function createEncryption(options: EncryptionOptions): Encryption {
  const given: any = options ?? {};
  for (const name of Object.keys(given)) {
    if (!KNOWN_OPTIONS.has(name)) {
      throw new EncryptionConfigError(`Unknown option "${name}" for createEncryption().`);
    }
  }
  const { keys, searchKey, keyProvider } = given as EncryptionOptions;
  if ((keys === undefined) === (keyProvider === undefined)) {
    throw new EncryptionConfigError('Pass either "keys" or "keyProvider" to createEncryption().');
  }
  if (keyProvider !== undefined && !isKeyProvider(keyProvider)) {
    throw new EncryptionConfigError('"keyProvider" must come from createKeyProvider().');
  }
  if (keyProvider !== undefined && searchKey !== undefined) {
    throw new EncryptionConfigError('With "keyProvider", return the "searchKey" from its load().');
  }

  const lazy = typeof keys === 'function' || typeof searchKey === 'function';
  let made: KeyRing | undefined;
  const makeRing = (): KeyRing =>
    new KeyRing({
      keys: typeof keys === 'function' ? keys() : (keys as KeyInput[]),
      searchKey: typeof searchKey === 'function' ? searchKey() : searchKey,
    });
  if (!keyProvider && !lazy) made = makeRing(); // report a wrong key at once
  const ring = (): KeyRing => {
    if (isKeyProvider(keyProvider)) return keyProvider.current();
    return (made ??= makeRing());
  };

  return {
    protect,
    Column: (columnOptions = {}) => {
      checkOptions(columnOptions);
      return (target, property) => {
        if (typeof property !== 'string') {
          throw new EncryptionConfigError('An encrypted column needs a property with a name.');
        }
        const type = columnOptions.type ?? inferType(target, property);
        const unique = columnOptions.unique === true;
        const searchable = unique || columnOptions.searchable === true;
        const { normalize, context, name } = columnOptions;
        checkSearch(type, searchable, normalize);
        if (searchable) {
          if (isKeyProvider(keyProvider)) keyProvider.needsSearchKey = true;
          else if (searchKey === undefined) throw new EncryptionConfigError(MISSING_SEARCH_KEY);
        }
        const spec: ColumnSpec = { type, searchable, unique, normalize, context, ring };
        const { nullable, select, insert, update, comment } = columnOptions;
        const passed = { name, nullable, select, insert, update, comment };
        Column({
          ...Object.fromEntries(Object.entries(passed).filter(([, value]) => value !== undefined)),
          type: 'text',
          transformer: new UnprotectedColumn(spec),
        })(target, property);
        if (!searchable) return;
        const hash = hashProperty(property);
        Column({
          ...(name === undefined ? {} : { name: `${name}_hash` }),
          type: 'varchar',
          length: HASH_COLUMN_LENGTH,
          nullable: true,
          select: false,
          insert: false,
          update: false,
          generatedType: 'STORED',
          asExpression: HASH_OF,
        })(target, hash);
        Index({ unique })(target, hash);
      };
    },
  };
}

function checkOptions(options: EncryptedColumnOptions): void {
  for (const name of Object.keys(options)) {
    if (!KNOWN_COLUMN_OPTIONS.has(name)) {
      throw new EncryptionConfigError(
        name === 'default'
          ? 'An encrypted column cannot have a "default": the database would store it as a readable ' +
              'value. Set it in the class: "status = \'new\'".'
          : `Unknown option "${name}" for an encrypted column.`,
      );
    }
  }
  const { type, context, normalize } = options;
  if (type !== undefined && !TYPES.has(type)) {
    throw new EncryptionConfigError(
      `The type of an encrypted column is one of ${[...TYPES].join(', ')}. The database stores text.`,
    );
  }
  if (normalize !== undefined && normalize !== false && typeof normalize !== 'function') {
    throw new EncryptionConfigError('"normalize" must be a function or false.');
  }
  if (context !== undefined && (typeof context !== 'string' || !/^[^\0]+$/.test(context))) {
    throw new EncryptionConfigError('"context" must be a non-empty text without NUL characters.');
  }
}

function checkSearch(
  type: ValueType,
  searchable: boolean,
  normalize: EncryptedColumnOptions['normalize'],
): void {
  if (searchable && type === 'json') {
    // Two equal objects can have their keys in another order, so their
    // hashes would differ and a search would silently miss rows.
    throw new EncryptionConfigError('A json column cannot be searchable or unique.');
  }
  if (normalize !== undefined && !searchable) {
    throw new EncryptionConfigError(
      '"normalize" only has a meaning with "searchable: true" or "unique: true".',
    );
  }
}

/** The type that TypeScript wrote down for the property. */
function inferType(target: object, property: string): ValueType {
  const found = (Reflect as any).getMetadata?.('design:type', target, property);
  switch (found) {
    case undefined: // esbuild does not write types down
    case Object: // "string | null"
    case String:
      return 'text';
    case Number:
      return 'number';
    case Boolean:
      return 'boolean';
    case BigInt:
      return 'bigint';
    case Date:
      return 'date';
    case Buffer:
    case Uint8Array:
      return 'bytes';
    default:
      throw new EncryptionConfigError(
        `Write the type of the encrypted property "${property}", for example "type: 'json'".`,
      );
  }
}
