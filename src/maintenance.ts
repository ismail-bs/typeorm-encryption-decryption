/**
 * Helpers for tables that already hold encrypted data: which keys are in use,
 * and writing everything again with the current keys.
 *
 * Responsibility: read stored values page by page in primary key order, and
 * replace those that are not written with the current encryption key and
 * search key.
 * Depends on: `protect.ts` (tables, a way past the guard), `columns.ts`,
 * `crypto.ts`, typeorm. Used by: applications and scripts, through `index.ts`.
 *
 * Safety choices:
 * - A row is only updated if its stored value is still the one that was read,
 *   so a write by the application at the same moment is never overwritten.
 * - Plain SQL updates, so `@UpdateDateColumn()`, `@VersionColumn()` and
 *   subscribers do not notice them. (Database triggers do run.)
 * - Stops with an error at a value it cannot decrypt: nothing is skipped
 *   silently. Everything written before that point is complete and correct.
 */
import type { DataSource, EntityManager, EntityTarget } from 'typeorm';
import type { EncryptedColumn } from './columns';
import { parseStored } from './crypto';
import { EncryptionConfigError } from './errors';
import type { GuardedTable } from './guard';
import { protectionOf, type RawQuery } from './protect';
import type { Dialect } from './sql';

/**
 * What {@link encryptionStatus} found in one column.
 *
 * @since 1.0.0
 */
export interface ColumnStatus {
  /** Rows with a value. */
  values: number;
  /** Rows where the column is null. */
  nulls: number;
  /** Number of values per key id. */
  keys: Record<string, number>;
  /** Values without a search hash. In a searchable column, searches do not find them until `reencrypt()` has run. */
  withoutHash: number;
  /**
   * Values whose search hash was not made with the current (first) search key.
   * Unless their key is also in the list, searches do not find them.
   */
  otherSearchKey: number;
  /** Values that are not in the encrypted format. */
  notEncrypted: number;
}

/**
 * Options of {@link reencrypt}.
 *
 * @since 1.0.0
 */
export interface ReencryptOptions {
  /** Rows read at a time. Default: 500. */
  batchSize?: number;
  /** Count what would be written, without writing. Default: `false`. */
  dryRun?: boolean;
  /** Continue after this row: the `cursor` of an earlier run or of `onProgress`. */
  after?: unknown[];
  /** Called after every batch, with the totals so far. */
  onProgress?: (progress: ReencryptResult) => void;
  /** Stops before the next batch when aborted; the result so far is returned. */
  signal?: AbortSignal;
}

/**
 * Totals of {@link reencrypt}.
 *
 * @since 1.0.0
 */
export interface ReencryptResult {
  /** Rows read. */
  scanned: number;
  /** Rows written again (with `dryRun`: rows that need it). */
  updated: number;
  /**
   * Rows given up on because the application changed them again and again
   * at the same moment. Not 0? Run `reencrypt()` once more.
   */
  skipped: number;
  /** Primary key values of the last row read; pass it as `after` to continue. */
  cursor?: unknown[];
  /** Whether the end of the table was reached. */
  done: boolean;
}

/** How often a row is tried that changes at the same moment. */
const ATTEMPTS = 5;

/** A table with its columns, and a way to run SQL on it past the guard. */
interface Work {
  dialect: Dialect;
  /** The table, quoted. */
  from: string;
  escape(name: string): string;
  columns: { path: string; name: string; column: EncryptedColumn }[];
  metadata: any;
  /** `?` stands for a parameter in every dialect. */
  run(sql: string, params?: unknown[]): Promise<Record<string, any>[]>;
  /** Like `run`, for UPDATE. Returns the number of rows. */
  change(sql: string, params: unknown[]): Promise<number>;
}

/** Runs `task` with a query runner, which is released afterwards if it was made here. */
async function withTable<R>(
  db: DataSource | EntityManager,
  entity: EntityTarget<any>,
  task: (work: Work) => Promise<R>,
): Promise<R> {
  const given: any = db;
  // An EntityManager calls it "connection" in TypeORM 0.3, "dataSource" in 1.x.
  const source: any =
    typeof given?.buildMetadatas === 'function' ? given : (given?.dataSource ?? given?.connection);
  const protection = protectionOf(source);
  const metadata: any = source.getMetadata(entity);
  const { dialect, tables } = protection.schema;
  const table: GuardedTable | undefined = tables.find(({ paths }) =>
    paths?.has(metadata.tablePath),
  );
  if (!table || table.columns.size === 0) {
    throw new EncryptionConfigError(`The table "${metadata.tableName}" has no encrypted columns.`);
  }
  const escape = (name: string): string => source.driver.escape(name);
  const paths = new Map<string, string>();
  for (const other of source.entityMetadatas) {
    if (!table.paths?.has(other.tablePath)) continue;
    for (const column of other.columns) paths.set(column.databaseName, column.propertyPath);
  }
  const existing = given === source ? undefined : given.queryRunner;
  const runner = existing ?? source.createQueryRunner();
  const raw: RawQuery = protection.raw(runner);
  const numbered = (sql: string): string => {
    let count = 0;
    return dialect === 'postgres' ? sql.replaceAll('?', () => `$${(count += 1)}`) : sql;
  };
  try {
    return await task({
      dialect,
      escape,
      from: [...(table.schema?.split('.') ?? []), table.name].map(escape).join('.'),
      columns: [...table.columns.values()].map((column) => ({
        path: paths.get(column.name) ?? column.name,
        name: escape(column.name),
        column,
      })),
      metadata,
      run: async (sql, params = []) => (await raw(numbered(sql), params, true)).records ?? [],
      change: async (sql, params) => (await raw(numbered(sql), params, true)).affected ?? 0,
    });
  } finally {
    if (!existing) await runner.release();
  }
}

/**
 * Counts, for every encrypted column of a table, how many values each key
 * has. Use it before you remove an old key, and to see whether
 * {@link reencrypt} is needed. Reads the whole table; decrypts nothing.
 *
 * @param db - The protected `DataSource`, or the `EntityManager` of a transaction.
 * @param entity - The entity class of the table.
 * @returns One {@link ColumnStatus} per encrypted column, by property name
 * (`profile.phone` for a column of an embedded class).
 * @throws {@link EncryptionConfigError} (`ERR_TFE_CONFIG`) if the table has no
 * encrypted columns, or the data source is not protected.
 * @example
 * ```ts
 * const status = await encryptionStatus(dataSource, User);
 * // { email: { values: 1200, nulls: 3, keys: { k1: 1000, k2: 200 }, ... } }
 * ```
 * @since 1.0.0
 */
export async function encryptionStatus(
  db: DataSource | EntityManager,
  entity: EntityTarget<any>,
): Promise<Record<string, ColumnStatus>> {
  return withTable(db, entity, async ({ columns, from, run, dialect }) => {
    const out: Record<string, ColumnStatus> = {};
    for (const { path, name, column } of columns) {
      // tfe1.HASH.SEARCHID.KEYID.BODY with a HASH of 32 and a SEARCHID of 8
      // characters, or tfe1...KEYID.BODY: every part has a known place.
      const position = dialect === 'postgres' ? 'strpos' : 'instr';
      const id = (start: number): string => {
        const rest = `substr(${name}, ${start}, 33)`;
        const length = `${position}(${rest}, '.') - 1`;
        // PostgreSQL refuses a negative length: a damaged value without a dot.
        return `substr(${rest}, 1, ${dialect === 'postgres' ? `greatest(${length}, 0)` : length})`;
      };
      const hashed = `substr(${name}, 1, 5) = 'tfe1.' AND substr(${name}, 38, 1) = '.' AND substr(${name}, 47, 1) = '.'`;
      const plain = `substr(${name}, 1, 7) = 'tfe1...'`;
      const rows = await run(
        `SELECT kind, search_id, ${dialect === 'mysql' ? 'MIN(key_id)' : 'key_id'} AS key_id, COUNT(*) AS total FROM (
           SELECT CASE WHEN ${name} IS NULL THEN 'null' WHEN ${plain} THEN 'plain'
                       WHEN ${hashed} THEN 'hashed' ELSE 'other' END AS kind,
                  CASE WHEN ${plain} THEN '' WHEN ${hashed} THEN substr(${name}, 39, 8) ELSE '' END AS search_id,
                  CASE WHEN ${plain} THEN ${id(8)} WHEN ${hashed} THEN ${id(48)} ELSE '' END AS key_id
           FROM ${from}) parts GROUP BY kind, search_id, ${dialect === 'mysql' ? 'BINARY key_id' : 'key_id'}`,
      );
      const status: ColumnStatus = {
        values: 0,
        nulls: 0,
        keys: {},
        withoutHash: 0,
        otherSearchKey: 0,
        notEncrypted: 0,
      };
      const keys = new Map<string, number>();
      for (const row of rows) {
        const count = Number(row.total);
        if (row.kind === 'null') {
          status.nulls += count;
          continue;
        }
        status.values += count;
        if (row.kind === 'other' || !/^[\w-]{1,32}$/.test(row.key_id)) {
          status.notEncrypted += count;
          continue;
        }
        keys.set(row.key_id, (keys.get(row.key_id) ?? 0) + count);
        if (row.kind === 'plain') status.withoutHash += count;
        else if (column.spec.searchable && row.search_id !== column.spec.ring().searchKeyIds[0]) {
          status.otherSearchKey += count;
        }
      }
      status.keys = Object.fromEntries(keys);
      out[path] = status;
    }
    return out;
  });
}

/** The value to store instead, or undefined if the stored one is current. */
function renew(column: EncryptedColumn, stored: string): string | undefined {
  const plain = column.encode(column.from(stored));
  const parts = parseStored(stored);
  const { primaryId, searchKeyIds } = column.spec.ring();
  const { searchable } = column.spec;
  const hash = searchable ? column.hashes(plain)[0].slice('tfe1.'.length, -1) : '';
  const searchKeyId = searchable ? searchKeyIds[0] : '';
  if (parts?.keyId === primaryId && parts.hash === hash && parts.searchKeyId === searchKeyId) {
    return undefined;
  }
  return column.seal(plain);
}

/** One value of `after` as the database reads it. */
function cursorText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'bigint') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw new EncryptionConfigError(
    '"after" must be the "cursor" of an earlier run, or simple values of the primary key.',
  );
}

/** A primary key column: how to read it as text, and how to compare it with that text. */
interface KeyColumn {
  name: string;
  text: string;
  /** `?` with a cast to the type of the column, so that no digit is lost. */
  value: string;
}

async function keyColumns({ dialect, metadata, escape, from, run }: Work): Promise<KeyColumn[]> {
  const names: string[] = metadata.primaryColumns.map((column: any) => column.databaseName);
  if (names.length === 0) {
    throw new EncryptionConfigError('reencrypt() needs a table with a primary key.');
  }
  if (dialect === 'sqlite') {
    // SQLite itself turns the text into the type of the column in a comparison.
    return names.map((name) => ({
      name: escape(name),
      text: `CAST(${escape(name)} AS TEXT)`,
      value: '?',
    }));
  }
  if (dialect === 'postgres') {
    const types = await run(
      // -1: without it, char(5) would become char(1) and lose letters.
      `SELECT attname AS name, format_type(atttypid, -1) AS type FROM pg_catalog.pg_attribute
       WHERE attrelid = to_regclass(?) AND attnum > 0 AND NOT attisdropped`,
      [from],
    );
    return names.map((name) => ({
      name: escape(name),
      text: `${escape(name)}::text`,
      value: `?::text::${types.find((column) => column.name === name)?.type ?? 'text'}`,
    }));
  }
  const columns = await run(
    `SELECT COLUMN_NAME AS \`name\`, DATA_TYPE AS \`type\`, COLUMN_TYPE AS \`full\`
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?`,
    [metadata.database ?? null, metadata.tableName],
  );
  return names.map((name) => {
    const found = columns.find((column) => column.name.toLowerCase() === name.toLowerCase());
    const type = String(found?.type).toLowerCase();
    const column = escape(name);
    // MySQL compares a whole number with a text as floating point: 9007199254740993 = '9007199254740992'
    if (/int$/.test(type)) {
      const sign = /unsigned/i.test(found?.full) ? 'UNSIGNED' : 'SIGNED';
      return { name: column, text: `CAST(${column} AS CHAR)`, value: `CAST(? AS ${sign})` };
    }
    if (type === 'decimal') {
      return { name: column, text: `CAST(${column} AS CHAR)`, value: 'CAST(? AS DECIMAL(65, 30))' };
    }
    if (type === 'binary' || type === 'varbinary') {
      return { name: column, text: `HEX(${column})`, value: 'UNHEX(?)' };
    }
    if (type === 'enum' || type === 'set') {
      // By its number. ORDER BY uses the number, but "> 'email'" would compare
      // the texts, and rows would be left out without an error.
      return {
        name: column,
        text: `CAST(${column} + 0 AS CHAR)`,
        value: 'CAST(? AS UNSIGNED)',
      };
    }
    // Not cast: the result would have the collation of the connection.
    const isText = /char$|text$/.test(type);
    return { name: column, text: isText ? column : `CAST(${column} AS CHAR)`, value: '?' };
  });
}

/**
 * Writes every encrypted value of a table again that does not use the current
 * encryption key, the current search key, or the current `searchable` and
 * `normalize` settings. Run it after changing any of them, before you remove
 * an old key. Safe to run while the application is in use, to stop, and to
 * run again. A process with the old settings can still write old values, so
 * remove a key only when {@link encryptionStatus} no longer counts it.
 *
 * If it stops with an error at a row (a value that cannot be decrypted, or a
 * duplicate that a unique index refuses), the error has the primary key of
 * that row in its property `primaryKey`.
 *
 * @param db - The protected `DataSource`, or the `EntityManager` of a transaction.
 * @param entity - The entity class of the table. It needs a primary key.
 * @param options - See {@link ReencryptOptions}.
 * @returns The totals, see {@link ReencryptResult}.
 * @throws {@link EncryptionConfigError} (`ERR_TFE_CONFIG`) if the table has no
 * encrypted columns or no primary key, if the data source is not protected, or
 * if `after` has a value that is not usable.
 * @throws {@link DecryptionError} (`ERR_TFE_DECRYPT`) at a value that cannot
 * be decrypted, for example because its key was removed.
 * @example
 * ```ts
 * // keys: [{ id: 'k2', key: newKey }, { id: 'k1', key: oldKey }]
 * const { updated } = await reencrypt(dataSource, User);
 * ```
 * @since 1.0.0
 */
export async function reencrypt(
  db: DataSource | EntityManager,
  entity: EntityTarget<any>,
  options: ReencryptOptions = {},
): Promise<ReencryptResult> {
  const { batchSize = 500, dryRun = false, onProgress, signal } = options;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new EncryptionConfigError('"batchSize" must be a whole number of at least 1.');
  }
  return withTable(db, entity, async (work) => {
    const { columns, from, run, change, metadata, escape } = work;
    const keys = await keyColumns(work);
    if (options.after !== undefined && options.after.length !== keys.length) {
      throw new EncryptionConfigError('"after" must have one value per primary key column.');
    }
    const isRow = keys.map(({ name, value }) => `${name} = ${value}`).join(' AND ');
    // (a, b) > (1, 2) is a > 1 OR (a = 1 AND b > 2)
    const isLater = keys
      .map(({ name, value }, i) =>
        [...keys.slice(0, i).map((key) => `${key.name} = ${key.value}`), `${name} > ${value}`].join(
          ' AND ',
        ),
      )
      .map((part) => `(${part})`)
      .join(' OR ');
    const laterParams = (cursor: unknown[]): unknown[] =>
      cursor.flatMap((_, i) => cursor.slice(0, i + 1));
    // As text, so every driver returns the same thing and a big number or a
    // timestamp in the key keeps all its digits.
    const selected = [
      ...keys.map(({ text }, i) => `${text} AS k${i}`),
      // A key whose text does not lead back to it (null, or a float that the
      // server shortens) would not find its row, which then looks deleted.
      `CASE WHEN ${keys
        .map(({ name, text, value }) => `${name} = ${value.replace('?', () => `(${text})`)}`)
        .join(' AND ')} THEN 1 ELSE 0 END AS key_is_exact`,
      ...columns.map(({ name }, i) => `${name} AS v${i}`),
    ].join(', ');
    // MySQL changes a column with ON UPDATE CURRENT_TIMESTAMP by itself, unless it is written.
    const untouched = metadata.columns
      .filter((column: any) => column.onUpdate || (work.dialect === 'mysql' && column.isUpdateDate))
      .map((column: any) => `${escape(column.databaseName)} = ${escape(column.databaseName)}`);

    const result: ReencryptResult = { scanned: 0, updated: 0, skipped: 0, done: false };
    if (options.after) result.cursor = options.after.map(cursorText);

    const renewRow = async (first: Record<string, any>, id: unknown[]): Promise<void> => {
      let row: Record<string, any> | undefined = first;
      for (let attempt = 0; row && attempt < ATTEMPTS; attempt++) {
        const set: string[] = [];
        const unchanged: string[] = [];
        const written: unknown[] = [];
        const read: unknown[] = [];
        for (const [index, { name, column }] of columns.entries()) {
          const stored = row[`v${index}`] as string | null;
          const renewed = stored === null ? undefined : renew(column, stored);
          if (renewed === undefined) continue;
          set.push(`${name} = ?`);
          written.push(renewed);
          unchanged.push(`${name} = ?`);
          read.push(stored);
        }
        if (set.length === 0) return;
        const sql =
          `UPDATE ${from} SET ${[...set, ...untouched].join(', ')} ` +
          `WHERE ${isRow} AND ${unchanged.join(' AND ')}`;
        if (dryRun || (await change(sql, [...written, ...id, ...read])) > 0) {
          result.updated += 1;
          return;
        }
        // The application wrote or deleted the row in the meantime: look again.
        [row] = await run(`SELECT ${selected} FROM ${from} WHERE ${isRow}`, id);
      }
      if (row) result.skipped += 1;
    };

    while (!signal?.aborted) {
      // Ordered by the column itself, not by its text: "10" is before "9".
      const names = keys.map(({ name }) => `t.${name}`).join(', ');
      const page = await run(
        `SELECT ${selected} FROM ${from} t${result.cursor ? ` WHERE ${isLater}` : ''} ` +
          `ORDER BY ${names} LIMIT ${batchSize}`,
        result.cursor ? laterParams(result.cursor) : [],
      );
      for (const row of page) {
        const cursor = keys.map((_, index) => row[`k${index}`]);
        if (Number(row.key_is_exact) !== 1) {
          throw new EncryptionConfigError(
            'reencrypt() cannot continue: a primary key value of this table is null, or its text ' +
              'form is not exact. Is the primary key in your entity the one in the database?',
          );
        }
        result.scanned += 1;
        try {
          await renewRow(row, cursor);
        } catch (error) {
          // Not in the message, which may be logged: a key can be personal data.
          if (error instanceof Error) Object.assign(error, { primaryKey: cursor });
          throw error;
        }
        result.cursor = cursor;
      }
      if (page.length < batchSize) result.done = true;
      onProgress?.({ ...result });
      if (result.done) break;
    }
    return result;
  });
}
