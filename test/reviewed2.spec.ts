/** One test for every problem that the second independent review found. */
import 'reflect-metadata';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Column, Entity, Equal, In, ManyToOne, Not, PrimaryColumn } from 'typeorm';
import { createEncryption, createKeyProvider, encryptionStatus, reencrypt } from '../src/index';
import { closeAll, db, isMysql, isOld, isPostgres, isSqlite, open } from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const S = { searchable: true, normalize: false } as const;
const p = isPostgres ? '$1' : '?';
const REFUSED = { code: 'ERR_TFE_UNSUPPORTED' };
afterAll(closeAll);

@Entity('users')
class User {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @enc.Column({ ...S }) email!: string;
  @enc.Column({ nullable: true }) note!: string | null;
}
@Entity('posts')
class Post {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @Column({ type: 'varchar', length: 50, nullable: true }) title!: string | null;
  @ManyToOne(() => User) author!: User;
}
@Entity('tags')
class Tag {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @Column({ type: 'varchar', length: 50, nullable: true }) email!: string | null;
}
const start = async () => {
  const opened = await open([User, Post, Tag], enc.protect);
  const { source, wire } = opened;
  await source.getRepository(User).insert({ id: 1, email: 'READABLE' });
  await source.getRepository(Post).insert({ id: 1, title: 'x', author: { id: 1 } });
  await source.getRepository(Tag).insert({ id: 1 });
  wire.length = 0;
  return opened;
};

describe('a table after a comma', () => {
  it.each([
    'posts p JOIN tags t ON t.id = p.id, users u',
    'posts p LEFT JOIN tags t ON (t.id = p.id), users u',
    'posts p JOIN tags t ON t.id = p.id JOIN tags s ON s.id = t.id, users u',
    'tags t, posts p JOIN tags s ON s.id = p.id, users u',
  ])('is seen after ON: %s', async (from) => {
    const { source, wire } = await start();
    const sql = `SELECT p.id AS id FROM ${from} WHERE u.id = p.id AND u.email = ${p}`;
    expect(await source.query(sql, ['READABLE'])).toEqual([{ id: 1 }]);
    expect(JSON.stringify(wire)).not.toContain('READABLE');
  });

  it.runIf(isMysql)('cannot be written to', async () => {
    const { source, wire } = await start();
    const update = 'UPDATE posts p JOIN tags t ON t.id = p.id, users u SET u.email = ?';
    await expect(source.query(update, ['READABLE'])).rejects.toMatchObject(REFUSED);
    expect(wire).toEqual([]);
  });
});

describe('a whole entity as a parameter', () => {
  it('is refused, and its values are nowhere', async () => {
    const { source, wire } = await start();
    const user = await source.getRepository(User).findOneByOrFail({ id: 1 });
    const posts = source.getRepository(Post);
    const builder = () => posts.createQueryBuilder('p');
    wire.length = 0;
    const all: (() => Promise<unknown>)[] = [
      () => posts.findBy({ author: Equal(user) }),
      () => posts.findBy({ author: Not(user) }),
      () => posts.findBy({ author: In([user]) }),
      () => posts.findBy({ author: Not({ email: 'READABLE' }) as any }),
      () => posts.findOneByOrFail({ author: Equal(user) }),
      () => posts.update({ author: Equal(user) } as any, { title: 'y' }),
      () =>
        builder()
          .where({ author: Equal(user) })
          .getMany(),
      () => builder().where('p.author = :user', { user }).getMany(),
      () =>
        builder()
          .where('p.author IN (:...users)', { users: [user] })
          .getMany(),
      () => source.query(`SELECT id FROM posts WHERE title = ${p}`, [user]),
    ];
    for (const [i, run] of all.entries()) {
      const error: any = await (async () => run())().then(
        () => 'no error',
        (caught: unknown) => caught,
      );
      expect(error, `case ${i}`).toMatchObject(REFUSED);
      expect(inspect(error, { depth: 10 })).not.toContain('READABLE');
    }
    expect(JSON.stringify(wire)).not.toContain('READABLE');
    // What to use instead.
    expect(await posts.findBy({ author: { id: Equal(user.id) } })).toHaveLength(1);
    expect(await posts.findBy({ author: { email: 'READABLE' } })).toHaveLength(1);
    await posts.update({ id: 1 }, { author: user });
    await posts.save({ id: 2, title: 'z', author: user });
    expect(await posts.countBy({ author: { id: 1 } })).toBe(2);
  });
});

describe('getOneOrFail() with a subquery', () => {
  it('does not show the value of the other table', async () => {
    const { source } = await start();
    const error = await source
      .getRepository(Post)
      .createQueryBuilder('p')
      .where(
        (qb) =>
          `p.author IN ${qb.subQuery().select('u.id').from(User, 'u').where('u.email = :e').getQuery()}`,
      )
      .setParameter('e', 'MISSING')
      .getOneOrFail()
      .catch((caught: unknown) => caught);
    expect((error as Error).name).toBe('EntityNotFoundError');
    expect(inspect(error, { depth: 10 })).not.toContain('MISSING');
  });
});

describe('upsert()', () => {
  it('works on a table with an ordinary column that has the name of an encrypted one', async () => {
    // "email" is encrypted in the table users, and ordinary here.
    @Entity('suppliers')
    class Supplier {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ unique: true, normalize: false }) code!: string;
      @Column({ type: 'varchar', length: 50 }) email!: string;
    }
    const { source } = await open([User, Supplier], enc.protect);
    const suppliers = source.getRepository(Supplier);
    await suppliers.upsert({ id: 1, code: 'c', email: 'old' }, ['code']);
    await suppliers.upsert({ id: 1, code: 'c', email: 'new' }, ['code']);
    expect(await suppliers.find()).toEqual([{ id: 1, code: 'c', email: 'new' }]);
  });
});

describe.runIf(isMysql)('INSERT IGNORE', () => {
  it('needs a value for every NOT NULL column', async () => {
    const { source } = await start();
    const insert = (values: any) =>
      source.createQueryBuilder().insert().into(User).values(values).orIgnore().execute();
    await expect(insert({ id: 2 })).rejects.toMatchObject(REFUSED);
    await expect(insert({ id: 2, email: null })).rejects.toMatchObject(REFUSED);
    await expect(insert([{ id: 2, email: 'b' }, { id: 3 }])).rejects.toMatchObject(REFUSED);
    await expect(source.query('INSERT IGNORE INTO users (id) VALUES (2)')).rejects.toMatchObject(
      REFUSED,
    );
    await expect(source.query('UPDATE IGNORE users SET email = NULL')).rejects.toMatchObject(
      REFUSED,
    );
    await insert({ id: 2, email: 'b' }); // "note" may be empty
    expect(await source.getRepository(User).count()).toBe(2);
  });
});

describe.skipIf(isSqlite)('one table, written in two ways', () => {
  it('is noticed', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({}) email!: string;
    }
    const { source } = await open([Person], enc.protect);
    const schema = isPostgres ? 'public' : undefined;
    const database = isMysql ? (source.driver.database as string) : undefined;
    @Entity('people', { schema, database })
    class Same {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'text' }) email!: string;
    }
    const { DataSource } = await import('typeorm');
    const both = new DataSource({
      ...source.options,
      entities: [Person, Same],
      synchronize: false,
    });
    const error = await enc
      .protect(both)
      .initialize()
      .catch((caught: unknown) => caught);
    if (both.isInitialized) await both.destroy();
    expect(error).toMatchObject({ code: 'ERR_TFE_CONFIG' });
  });
});

describe('a column with values from before it was searchable', () => {
  it('gives a warning on a search, and none after reencrypt()', async () => {
    const entity = (options: object) => {
      @Entity('late')
      class Late {
        @PrimaryColumn({ type: 'int' }) id!: number;
        @enc.Column({ nullable: true, ...options }) email!: string | null;
      }
      return Late as new () => { id: number; email: string | null };
    };
    if (isSqlite) return; // the database is gone with its connection
    const Before = entity({});
    const After = entity(S);
    const first = await open([Before], enc.protect);
    await first.source.getRepository(Before).insert({ id: 1, email: 'a' });
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      const { DataSource } = await import('typeorm');
      const second = enc.protect(
        new DataSource({ ...first.options, entities: [After] } as typeof first.options),
      );
      await second.initialize();
      const rows = second.getRepository(After);
      await rows.insert({ id: 2, email: 'b' });
      expect(warn).not.toHaveBeenCalled(); // only a search needs to read
      expect(await rows.findBy({ email: 'a' })).toEqual([]);
      expect(warn.mock.calls.map(([, options]: any) => options.code)).toEqual(['TFE_KEY005']);
      await reencrypt(second, After);
      expect(await rows.countBy({ email: 'a' })).toBe(1);
      await second.destroy();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('encryptionStatus()', () => {
  it('counts key ids that differ only in case apart', async () => {
    let keys = [{ id: 'PROD', key: key(1) }];
    const keyProvider = createKeyProvider({ load: () => ({ keys, searchKey: key(9) }) });
    const other = createEncryption({ keyProvider });
    @Entity('notes')
    class Note {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @other.Column({}) text!: string;
    }
    const { source } = await open([Note], other.protect);
    const notes = source.getRepository(Note);
    await notes.insert([
      { id: 1, text: 'a' },
      { id: 2, text: 'b' },
    ]);
    keys = [{ id: 'prod', key: key(2) }, ...keys];
    await keyProvider.refresh();
    await notes.insert({ id: 3, text: 'c' });
    expect((await encryptionStatus(source, Note)).text.keys).toEqual({ PROD: 2, prod: 1 });
    expect(await notes.count()).toBe(3);
  });
});

describe('SQL that hides a table or a value', () => {
  const write = `UPDATE users SET email = 'x'`;
  const cases: [string, boolean][] = [
    [`CREATE RULE r AS ON INSERT TO posts DO UPDATE users SET email = 'x'`, isPostgres],
    [`ALTER TABLE users ALTER COLUMN email TYPE text USING lower(email)`, isPostgres],
    [`ALTER TABLE users ADD COLUMN low text GENERATED ALWAYS AS (lower(email)) STORED`, isPostgres],
    [`ALTER TABLE users ADD CHECK (length(email) > 3)`, !isSqlite],
    [`WITH d AS (DELETE FROM posts USING tags t, users u RETURNING 1) SELECT 1`, isPostgres],
    [`CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO ${write}`, isMysql],
    [`PREPARE s FROM '${write.replace(/'/g, '"')}'`, isMysql],
    [`SELECT 1.0FROM users u WHERE u.email = ${p}`, true],
    [`SELECT 1e5FROM users u WHERE u.email = ${p}`, true],
    [`LISTEN a; ${write}`, isPostgres],
    [`UPDATE OR ROLLBACK users SET email = 'x'`, isSqlite],
    [`SELECT id FROM users WHERE LOWER("emailHash") = ${p}`, !isMysql],
    [`SELECT id FROM users WHERE ("emailHash") = ${p}`, !isMysql],
    [`SELECT id FROM users WHERE COALESCE(\`emailHash\`, '') = ?`, isMysql],
    [`SELECT id FROM users WHERE (id, \`emailHash\`) IN ((1, ?))`, isMysql],
  ];
  it.each(cases.filter(([, here]) => here).map(([sql]) => [sql]))('is refused: %s', async (sql) => {
    const { source, wire } = await start();
    const params = sql.includes(p) ? ['READABLE'] : [];
    await expect(source.query(sql, params)).rejects.toMatchObject(REFUSED);
    expect(wire).toEqual([]);
  });
});

describe('ordinary statements', () => {
  const cases: [string, unknown[], boolean][] = [
    // The driver better-sqlite3 has no list of values for numbered parameters.
    [`SELECT title FROM posts WHERE id = ?1`, [1], db === 'sqljs'],
    [`NOTIFY users`, [], isPostgres],
    [`LISTEN users`, [], isPostgres],
    [`SHOW COLUMNS FROM users`, [], isMysql],
    [`SELECT /*! SQL_NO_CACHE */ id FROM posts`, [], isMysql],
    [`SELECT position('a' in title) AS n FROM posts`, [], !isSqlite],
    [`SELECT id FROM posts WHERE title IS NOT NULL ORDER BY id LIMIT 1`, [], true],
  ];
  it.each(cases.filter(([, , here]) => here))('are left alone: %s', async (sql, params) => {
    const { source } = await start();
    await source.query(sql, params);
  });
});

describe('entities with the names of system tables', () => {
  it('can be created and used', async () => {
    const names = [
      'tables',
      'columns',
      'statistics',
      'key_column_usage',
      'referential_constraints',
    ];
    const entities = names.map((name) => {
      @Entity(name)
      class Row {
        @PrimaryColumn({ type: 'int' }) id!: number;
        @enc.Column({ ...S }) secret!: string;
      }
      return Row;
    });
    const { source } = await open(entities, enc.protect);
    await source.synchronize();
    for (const entity of entities) {
      await source.getRepository(entity).insert({ id: 1, secret: 'a' });
      expect(await source.getRepository(entity).countBy({ secret: 'a' })).toBe(1);
    }
  });
});

describe.runIf(isMysql)('a SET in the primary key', () => {
  it('reencrypt() reaches every row', async () => {
    @Entity('sets')
    class Row {
      @PrimaryColumn({ type: 'set', enum: ['b', 'a', 'c'] }) kind!: string[];
      @enc.Column({}) secret!: string;
    }
    const { source } = await open([Row], enc.protect);
    const kinds = [['b'], ['a'], ['c'], ['b', 'a'], ['a', 'c']];
    await source.getRepository(Row).insert(kinds.map((kind) => ({ kind, secret: 'x' })));
    const done = await reencrypt(source, Row, { batchSize: 1 });
    expect(done).toMatchObject({ scanned: 5, done: true });
  });
});

it.runIf(isOld)('TypeORM 0.3: a loaded entity in delete() works by its id', async () => {
  const { source, wire } = await start();
  const user = await source.getRepository(User).findOneByOrFail({ id: 1 });
  await source.getRepository(Post).delete({ author: user } as any);
  expect(await source.getRepository(Post).count()).toBe(0);
  expect(JSON.stringify(wire)).not.toContain('READABLE');
});
