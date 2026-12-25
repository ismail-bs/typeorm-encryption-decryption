/**
 * The database for the tests. Default: SQLite in the process, no server needed.
 *
 * TFE_DB: better-sqlite3 (default), sqljs, postgres, mysql or mariadb.
 * TFE_DB_URL: the server, for the last three. The tests create and drop
 * databases of their own there, with names that start with "tfe_test_".
 */
import { DataSource, type DataSourceOptions, type Logger } from 'typeorm';

export type DbType = 'better-sqlite3' | 'sqljs' | 'postgres' | 'mysql' | 'mariadb';

export const db = (process.env.TFE_DB ?? 'better-sqlite3') as DbType;
export const isSqlite = db === 'better-sqlite3' || db === 'sqljs';
export const isPostgres = db === 'postgres';
export const isMysql = db === 'mysql' || db === 'mariadb';
/** TypeORM 0.3 */
export const isOld = process.env.TFE_TYPEORM === '03';

/** Every statement and its parameters, as the driver gets them. */
export type Wire = { sql: string; params: unknown[] }[];

const url = process.env.TFE_DB_URL ?? '';
if (!isSqlite && !url) throw new Error('Set TFE_DB_URL to a server that is only for tests.');

let counter = 0;
const cleanups: (() => Promise<unknown>)[] = [];

// MySQL 8.4 only accepts the first login of a user over TLS. The certificate is its own.
const tls = db === 'mysql' ? { ssl: { rejectUnauthorized: false } } : {};

// Many data sources are open at the same time, and a server has 100 connections
// (PostgreSQL) or 151 (MySQL). So an idle one is given back soon.
const idle = isPostgres
  ? { extra: { idleTimeoutMillis: 200 } }
  : isMysql
    ? { extra: { maxIdle: 1, idleTimeout: 200 } }
    : {};

/** Closes everything that the tests of this file opened. Call it in afterAll. */
export async function closeAll(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

/**
 * Options for a new, empty database. `exact`: texts are equal only if they are
 * the same, as with encrypted columns. MySQL and MariaDB need a collation for
 * that, on the connection too: they conclude from "a = ? AND a = ?" that both
 * parameters are equal, by the rules of the connection.
 */
export async function emptyDatabase(exact = false): Promise<DataSourceOptions> {
  if (db === 'better-sqlite3') return { type: 'better-sqlite3', database: ':memory:' };
  if (db === 'sqljs') return { type: 'sqljs' } as DataSourceOptions;
  const name = `tfe_test_${process.pid}_${(counter += 1)}`;
  const admin = new DataSource({ type: db, url, ...tls } as DataSourceOptions);
  await admin.initialize();
  const collation = db === 'mysql' ? 'utf8mb4_0900_bin' : 'utf8mb4_nopad_bin';
  await admin.query(`CREATE DATABASE ${name}${exact && isMysql ? ` COLLATE ${collation}` : ''}`);
  await admin.destroy();
  cleanups.push(async () => {
    const again = new DataSource({ type: db, url, ...tls } as DataSourceOptions);
    await again.initialize();
    await again.query(`DROP DATABASE ${name}`);
    await again.destroy();
  });
  const target = new URL(url);
  target.pathname = `/${name}`;
  const charset = exact && isMysql ? { charset: 'utf8mb4_bin' } : {};
  return { type: db, url: target.href, ...tls, ...charset, ...idle } as DataSourceOptions;
}

/**
 * As JSON, without the values this package stored: random base64url has "ada"
 * in it now and then. That these values hide the text is tested in crypto.spec.ts.
 */
export const withoutStored = (value: unknown): string =>
  JSON.stringify(value).replace(/tfe1\.[\w.-]*/g, 'stored');

/** Records what goes to the database. */
export function recorder(): { wire: Wire; logger: Logger } {
  const wire: Wire = [];
  const nothing = (): void => {};
  return {
    wire,
    logger: {
      logQuery: (sql, params: any) => void wire.push({ sql, params: params ?? [] }),
      logQueryError: nothing,
      logQuerySlow: nothing,
      logSchemaBuild: nothing,
      logMigration: nothing,
      log: nothing,
    },
  };
}

/** Closes a data source at the end of the file. */
export function closeLater<T extends DataSource>(source: T): T {
  cleanups.push(async () => {
    if (source.isInitialized) await source.destroy();
  });
  return source;
}

/** A data source with these entities and new tables. `prepare` is for enc.protect(). */
export async function open(
  entities: any[],
  prepare: (source: DataSource) => DataSource = (source) => source,
  extra: Record<string, unknown> = {},
  exact = false,
): Promise<{ source: DataSource; wire: Wire; options: DataSourceOptions }> {
  const { wire, logger } = recorder();
  const options = {
    ...(await emptyDatabase(exact)),
    entities,
    logger,
    logging: true,
    synchronize: true,
    ...extra,
  } as DataSourceOptions;
  const source = closeLater(prepare(new DataSource(options)));
  await source.initialize();
  wire.length = 0;
  return { source, wire, options };
}
