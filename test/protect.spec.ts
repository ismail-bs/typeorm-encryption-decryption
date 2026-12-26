/** Features of TypeORM around the queries: cache, streams, migrations, logs, subscribers, values. */
import {
  Column,
  DataSource,
  Entity,
  EventSubscriber,
  In,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  QueryFailedError,
  type EntitySubscriberInterface,
  type QueryRunner,
} from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEncryption,
  createKeyProvider,
  EncryptionError,
  UnsupportedQueryError,
} from '../src/index';
import { SealedValue } from '../src/columns';
import {
  closeAll,
  closeLater,
  emptyDatabase,
  isMysql,
  isPostgres,
  isSqlite,
  open,
  type Wire,
  withoutStored,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const q = isMysql ? '`' : '"';
const p = (n: number): string => (isPostgres ? `$${n}` : '?');
afterAll(closeAll);

@Entity('users')
class User {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @enc.Column({ unique: true, normalize: false }) email!: string;
  @enc.Column({ nullable: true }) note!: string | null;
  @Column({ type: 'varchar', length: 30, nullable: true }) city!: string | null;
}

let source: DataSource;
let wire: Wire;
const users = () => source.getRepository(User);
const seen: any[] = [];
@EventSubscriber()
class Subscriber implements EntitySubscriberInterface {
  afterLoad(entity: any): void {
    seen.push(entity.email);
  }
}
beforeAll(async () => {
  ({ source, wire } = await open([User], enc.protect, {
    cache: true,
    subscribers: [Subscriber],
  }));
});
beforeEach(async () => {
  await users().createQueryBuilder().delete().execute();
  await users().insert([
    { email: 'ada', note: 'SECRET', city: 'p' },
    { email: 'bob', city: 'q' },
  ]);
  // Not queryResultCache.clear(): in TypeORM 0.3 it never gives its connection back.
  await source.query(`DELETE FROM ${q}query-result-cache${q}`);
  wire.length = 0;
});

describe('the query cache', () => {
  it('never gives the row of one value for another', async () => {
    const find = async (email: string) =>
      (await users().find({ where: { email }, cache: 60_000 })).map((user) => user.email);
    expect(await find('ada')).toEqual(['ada']);
    expect(await find('bob')).toEqual(['bob']);
    expect(await find('nobody')).toEqual([]);
    wire.length = 0;
    expect(await find('ada')).toEqual(['ada']);
    expect(wire.some(({ sql }) => /emailHash/.test(sql) && !/cache/.test(sql))).toBe(false); // from the cache
    const rows = await source.query(`SELECT * FROM ${q}query-result-cache${q}`);
    expect(rows).toHaveLength(3);
    expect(withoutStored(rows)).not.toMatch(/ada|bob|SECRET/);
  });
});

describe('other ways to the database', () => {
  it('query() checks and rewrites SQL text', async () => {
    const found = await source.query(`SELECT id FROM users WHERE email = ${p(1)}`, ['ada']);
    expect(found).toHaveLength(1);
    await expect(source.query(`SELECT id FROM users WHERE email LIKE 'a%'`)).rejects.toThrow(
      UnsupportedQueryError,
    );
    const write = source.query(`UPDATE users SET email = ${p(1)}`, ['x']);
    await expect(write).rejects.toThrow(/readable value/);
    expect(withoutStored(wire)).not.toMatch(/ada/);
  });

  it('a query taken from a builder can be run later', async () => {
    const [sql, params] = users()
      .createQueryBuilder('u')
      .select('u.id', 'id')
      .where({ email: In(['ada', 'bob']) })
      .getQueryAndParameters();
    expect(withoutStored(params)).not.toMatch(/ada/);
    expect(await source.query(sql, params)).toHaveLength(2);
    expect(await source.query(sql, [...params])).toHaveLength(2);
  });

  it.runIf(isPostgres || isMysql)('streams', async () => {
    const stream = await users().createQueryBuilder('u').where({ email: 'ada' }).stream();
    const rows: any[] = [];
    for await (const row of stream) rows.push(row);
    expect(rows).toHaveLength(1);
    const refused = users().createQueryBuilder('u').where('u.email > :x', { x: 'a' }).stream();
    await expect(refused).rejects.toThrow(UnsupportedQueryError);
    const runner = source.createQueryRunner();
    const text = runner.stream(`SELECT id FROM users WHERE email LIKE ${p(1)}`, ['a%']);
    await expect(text).rejects.toThrow(UnsupportedQueryError);
    await runner.release();
  });

  it('transactions, with their own query runner', async () => {
    await source.transaction(async (manager) => {
      await manager.save(User, { email: 'cy' });
      expect(await manager.countBy(User, { email: 'cy' })).toBe(1);
    });
    const runner = source.createQueryRunner();
    try {
      await runner.startTransaction();
      await runner.manager.update(User, { email: 'cy' }, { email: 'dee' });
      await runner.rollbackTransaction();
    } finally {
      if (!isSqlite) await runner.release();
    }
    expect(await users().existsBy({ email: 'cy' })).toBe(true);
  });

  it('raw results have the stored text', async () => {
    const raw = await users().createQueryBuilder('u').select('u.email', 'email').getRawMany();
    for (const { email } of raw) expect(email).toMatch(/^tfe1\./);
  });

  it('a sealed value that the guard has not seen stops at the driver', () => {
    const column = source.getMetadata(User).findColumnWithPropertyName('email') as any;
    const sealed: any = column.transformer.to('ada');
    expect(SealedValue.is(sealed)).toBe(true);
    expect(() => sealed.toPostgres()).toThrow(UnsupportedQueryError);
    expect(() => sealed.toSqlString()).toThrow(UnsupportedQueryError);
    expect(`${sealed} ${JSON.stringify(sealed)}`).toBe('[encrypted value] "[encrypted value]"');
  });
});

describe('errors, logs and subscribers', () => {
  it('have no readable value, except the entities', async () => {
    const error: any = await users()
      .insert({ email: 'ada', note: 'SECRET' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(QueryFailedError);
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(/"ada"|SECRET/);
    for (const { sql, params } of wire) {
      expect(sql + JSON.stringify(params)).not.toMatch(/"ada"|SECRET/);
    }
    seen.length = 0;
    await users().find();
    expect(seen.sort()).toEqual(['ada', 'bob']);
  });
});

describe('values', () => {
  it('that are hard to store', async () => {
    const texts = ['', ' ', "'", '\\', '\0a', '😀', 'x'.repeat(200_000), 'tfe1.x', '$1 ? :a'];
    for (const [index, note] of texts.entries()) {
      await users().insert({ email: `t${index}`, note });
      expect((await users().findOneByOrFail({ email: `t${index}` })).note).toBe(note);
    }
  });

  it('of the wrong type are refused without showing them', async () => {
    for (const note of [4242, true, {}, 'bad \ud800', Symbol('s')]) {
      const error: any = await users()
        .insert({ email: 'z', note: note as any })
        .catch((e) => e);
      expect(error).toBeInstanceOf(EncryptionError);
      expect(error.message).not.toMatch(/4242/);
    }
    await expect(users().insert({ email: 'z', note: ['a'] as any })).rejects.toThrow(/A list/);
    expect(await users().existsBy({ email: 'z' })).toBe(false);
  });

  it('of every type', async () => {
    @Entity('things')
    class Thing {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ type: 'bigint', searchable: true }) big!: bigint;
      @enc.Column({ type: 'bytes', searchable: true }) raw!: Buffer;
      @enc.Column({ type: 'boolean', searchable: true }) yes!: boolean;
      @enc.Column({ type: 'number', searchable: true }) ratio!: number;
      @enc.Column({ type: 'json' }) list!: unknown;
    }
    const { source: other, wire: sent } = await open([Thing], enc.protect);
    const things = other.getRepository(Thing);
    const thing = { id: 1, big: 2n ** 70n, raw: Buffer.from([0, 255]), yes: false, ratio: -0.1 };
    await things.save({ ...thing, list: [1, { a: null }] });
    const { list, ...rest } = await things.findOneByOrFail({
      big: 2n ** 70n,
      raw: Buffer.from([0, 255]) as any,
      yes: false,
      ratio: -0.1,
    });
    expect(rest).toEqual(thing);
    expect(list).toEqual([1, { a: null }]);
    sent.length = 0;
    await things.save({ ...thing, list: [1, { a: null }] });
    expect(sent.filter(({ sql }) => /^update/i.test(sql))).toEqual([]);
  });

  it('a "normalize" that fails or changes its argument', async () => {
    @Entity('days')
    class Day {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({
        type: 'date',
        searchable: true,
        normalize: (day: Date) => {
          day.setUTCHours(0, 0, 0, 0);
          return day;
        },
      })
      day!: Date;
      @enc.Column({
        searchable: true,
        nullable: true,
        normalize: (value: string) => String(BigInt(value)),
      })
      code!: string | null;
    }
    const { source: other } = await open([Day], enc.protect);
    const days = other.getRepository(Day);
    const day = new Date('2026-05-05T10:11:12Z');
    await days.insert({ id: 1, day });
    expect(day.toISOString()).toBe('2026-05-05T10:11:12.000Z');
    const found = await days.findOneByOrFail({ day: new Date('2026-05-05T23:00:00Z') });
    expect(found.day).toEqual(day);
    const error: any = await days.insert({ id: 2, day, code: 'SECRET' }).catch((e) => e);
    expect(error.message).toBe('The "normalize" function of days.code failed for a value.');
    expect(error.cause).toBeUndefined();
  });
});

describe('migrations', () => {
  it('create the same tables as synchronize, and change them back', async () => {
    const options = { ...(await emptyDatabase()), entities: [User] } as any;
    const fresh = closeLater(enc.protect(new DataSource(options)));
    await fresh.initialize();
    const { upQueries, downQueries } = await fresh.driver.createSchemaBuilder().log();
    expect(upQueries.map(({ query }) => query).join('\n')).toMatch(/emailHash/);
    // What "migration:generate" writes into a file
    class Create1700000000000 {
      name = 'Create1700000000000';
      async up(runner: QueryRunner): Promise<void> {
        for (const { query, parameters } of upQueries) await runner.query(query, parameters);
      }
      async down(runner: QueryRunner): Promise<void> {
        for (const { query, parameters } of [...downQueries].reverse()) {
          await runner.query(query, parameters);
        }
      }
    }
    // README, "Quick start": without entities TypeORM does not make its own table.
    // A new database for each: MySQL keeps the tables of a migration that failed.
    for (const prepare of [(plain: DataSource) => plain, enc.protect]) {
      const empty = { ...(await emptyDatabase()), entities: [] } as any;
      const source = closeLater(prepare(new DataSource(empty)));
      await source.initialize();
      source.migrations.push(new Create1700000000000());
      await expect(source.runMigrations()).rejects.toThrow(/typeorm_metadata/);
    }
    fresh.migrations.push(new Create1700000000000());
    expect(await fresh.runMigrations()).toHaveLength(1);
    expect((await fresh.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
    const repository = fresh.getRepository(User);
    await repository.insert({ email: 'ada' });
    expect(await repository.countBy({ email: 'ada' })).toBe(1);
    await fresh.undoLastMigration();
    await expect(repository.count()).rejects.toThrow(/users/); // no such table
  });

  it('a searchable column can be added to a table with data', async () => {
    const plain = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
    const make = (searchable: boolean) => {
      @Entity('grow')
      class Grow {
        @PrimaryColumn({ type: 'int' }) id!: number;
        @plain.Column(searchable ? { searchable, normalize: false } : {}) code!: string;
      }
      return Grow;
    };
    if (isSqlite) return; // a new connection is a new database
    const options = { ...(await emptyDatabase()), synchronize: true } as any;
    const Before = make(false);
    const before = closeLater(plain.protect(new DataSource({ ...options, entities: [Before] })));
    await before.initialize();
    await before.getRepository(Before).insert({ id: 1, code: 'x' });
    const After = make(true);
    const after = closeLater(plain.protect(new DataSource({ ...options, entities: [After] })));
    await after.initialize();
    // Written without a hash: found after reencrypt().
    expect(await after.getRepository(After).countBy({ code: 'x' })).toBe(0);
    const { reencrypt } = await import('../src/index');
    expect(await reencrypt(after, After)).toMatchObject({ updated: 1 });
    expect(await after.getRepository(After).countBy({ code: 'x' })).toBe(1);
  });

  it('a hash column that the database does not fill is noticed', async () => {
    const options = { ...(await emptyDatabase()), entities: [User] } as any;
    const wrong = closeLater(enc.protect(new DataSource(options)));
    await wrong.initialize();
    const id = isPostgres ? 'serial' : isMysql ? 'int AUTO_INCREMENT' : 'integer';
    await wrong.query(
      `CREATE TABLE users (id ${id} PRIMARY KEY, email text, ${q}emailHash${q} varchar(38), note text, city varchar(30))`,
    );
    const repository = wrong.getRepository(User);
    await expect(repository.findBy({ email: 'ada' })).rejects.toThrow(
      /is not filled by the database/,
    );
    await expect(repository.insert({ email: 'ada' })).rejects.toThrow(/is not filled/);
  });

  it('refuses SQL that would work and be wrong later', async () => {
    for (const sql of [
      'CREATE UNIQUE INDEX i ON users (email)',
      'CREATE VIEW v AS SELECT email FROM users',
      'CREATE TABLE copy AS SELECT * FROM users',
      `ALTER TABLE users ALTER COLUMN email SET DEFAULT 'x'`,
      'WITH u AS (SELECT * FROM users) SELECT * FROM u',
      'SELECT 1; DELETE FROM users',
    ]) {
      await expect(source.query(sql), sql).rejects.toThrow(UnsupportedQueryError);
    }
  });
});

describe('a key provider', () => {
  it('must be ready, and brings new keys', async () => {
    let current = 1;
    let start = (): void => {};
    const loading = new Promise<void>((done) => (start = done));
    const keyProvider = createKeyProvider({
      load: async () => {
        await loading;
        return {
          keys: [2, 1].slice(2 - current).map((n) => ({ id: `k${n}`, key: key(n) })),
          searchKey: key(9),
        };
      },
    });
    const provided = createEncryption({ keyProvider });
    @Entity('users')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @provided.Column({ searchable: true, normalize: false }) email!: string;
    }
    const { source: other } = await open([Person], provided.protect);
    const people = other.getRepository(Person);
    await expect(people.insert({ id: 1, email: 'a' })).rejects.toMatchObject({
      code: 'ERR_TFE_KEYS',
    });
    start();
    await keyProvider.ready();
    await people.insert({ id: 1, email: 'a' });
    current = 2;
    await keyProvider.refresh();
    await people.insert({ id: 2, email: 'a' });
    expect(await people.countBy({ email: 'a' })).toBe(2);
    const rows = await other.query('SELECT email FROM users ORDER BY id');
    expect(rows.map(({ email }: any) => email.split('.')[3])).toEqual(['k1', 'k2']);
    keyProvider.close();
  });

  it('warns when values have the hash of an unknown search key', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const old = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(7) });
    const [row] = await source.query('SELECT email FROM users');
    void row;
    const { EncryptedColumn } = await import('../src/columns');
    const { KeyRing } = await import('../src/crypto');
    const column = (search: number) =>
      new EncryptedColumn(
        {
          type: 'text',
          searchable: true,
          unique: false,
          ring: () => new KeyRing({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(search) }),
        },
        't.c',
        'c',
        'cHash',
      );
    const stored = column(7).seal(column(7).encode('x'));
    expect(column(9).from(stored)).toBe('x');
    expect(column(9).from(stored)).toBe('x');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({ code: 'TFE_KEY002' });
    warn.mockRestore();
    void old;
  });
});
