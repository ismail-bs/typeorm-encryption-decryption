/** One test for every problem that the fifth independent review found. */
import 'reflect-metadata';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  Column,
  DataSource,
  Entity,
  IsNull,
  ManyToOne,
  Not,
  PrimaryColumn,
  type DataSourceOptions,
} from 'typeorm';
import { compile, type Schema } from '../src/guard';
import { createEncryption, encryptionStatus } from '../src/index';
import {
  closeAll,
  closeLater,
  emptyDatabase,
  isMysql,
  isPostgres,
  isSqlite,
  open,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const S = { type: 'text', searchable: true, normalize: false } as const;
afterAll(closeAll);

describe('the search key', () => {
  it('causes a warning at the first search if older values have another one', async () => {
    if (isSqlite) return; // needs a second data source on the same data
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const codes = () => emit.mock.calls.map(([, more]: any) => more?.code);
    try {
      const options = await emptyDatabase();
      const start = async (table: string, searchKey: Buffer | Buffer[]) => {
        const one = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey });
        @Entity(table)
        class Person {
          @PrimaryColumn({ type: 'int' }) id!: number;
          @one.Column({ ...S }) email!: string;
        }
        const more = { entities: [Person], synchronize: true };
        const source = one.protect(new DataSource({ ...options, ...more } as DataSourceOptions));
        await closeLater(source).initialize();
        return source.getRepository(Person);
      };
      for (const table of ['wrong_key', 'changed_key']) {
        await (await start(table, key(9))).insert({ id: 1, email: 'a' });
      }
      // The way of the README: both keys are known, and the old value is found.
      expect(await (await start('changed_key', [key(7), key(9)])).countBy({ email: 'a' })).toBe(1);
      expect(codes()).toEqual([]);
      // A search that finds nothing reads nothing, and still it warns.
      expect(await (await start('wrong_key', key(7))).countBy({ email: 'a' })).toBe(0);
      expect(codes()).toEqual(['TFE_KEY002']);
    } finally {
      emit.mockRestore();
    }
  });
});

describe('the context', () => {
  const start = (...entities: any[]): Promise<void> => {
    const options = isPostgres ? { schema: 'app' } : {};
    const source = new DataSource({
      type: isPostgres ? 'postgres' : isMysql ? 'mysql' : 'better-sqlite3',
      database: ':memory:', // never connected
      ...options,
      entities,
    } as DataSourceOptions);
    return (enc.protect(source) as any).buildMetadatas();
  };

  it('cannot be the same for two columns of a table', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ context: 'users.email' }) mail!: string; // renamed
      @enc.Column() email!: string; // new
    }
    await expect(start(User)).rejects.toThrow(/users\.mail and .*users\.email .*context/s);
  });

  it('cannot be the same for two tables', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() email!: string;
    }
    @Entity('members')
    class Member {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ context: 'users.email' }) email!: string;
    }
    @Entity('members')
    class Other {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ context: 'users.email2' }) email!: string;
    }
    await expect(start(User, Member)).rejects.toMatchObject({ code: 'ERR_TFE_CONFIG' });
    await open([User, Other], enc.protect);
    await open([Member], enc.protect);
  });

  it.runIf(isPostgres)('cannot be the same for two schemas', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() email!: string;
    }
    @Entity({ name: 'users', schema: 'public' })
    class Public {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() email!: string;
    }
    await expect(start(User, Public)).rejects.toMatchObject({ code: 'ERR_TFE_CONFIG' });
  });
});

describe('the id of a key', () => {
  it('has at most 16 characters', () => {
    // What is left of the 38 characters of the hash column is random. With a
    // long id it would not be: "unique" would find duplicates that are none.
    const make = (id: string) => () => createEncryption({ keys: [{ id, key: key(1) }] });
    expect(make('2026-12-25_16-ch')).not.toThrow();
    expect(make('2026-12-25_17-cha')).toThrow(/1 to 16/);
  });
});

describe('encryptionStatus()', () => {
  it('counts damaged values too', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() email!: string;
    }
    const { source, options } = await open([Person], enc.protect);
    const people = source.getRepository(Person);
    await people.insert([1, 2, 3, 4].map((id) => ({ id, email: `${id}` })));
    const damaged = ['tfe1...nodot', 'tfe1...', `tfe1.${'a'.repeat(32)}.${'b'.repeat(8)}.nodot`];
    const write = async (sql: string): Promise<void> => {
      if (isSqlite) return (source.driver as any).databaseConnection.exec(sql);
      const plain = new DataSource({ ...options, entities: [] } as DataSourceOptions);
      await plain.initialize();
      await plain.query(sql);
      await plain.destroy();
    };
    for (const [i, value] of damaged.entries()) {
      await write(`UPDATE people SET email = '${value}' WHERE id = ${i + 1}`);
    }
    expect(await encryptionStatus(source, Person)).toEqual({
      email: expect.objectContaining({ values: 4, notEncrypted: 3, keys: { k1: 1 } }),
    });
  });
});

describe('a column with the name of a type', () => {
  it('does not stop another column of this type from having a default', async () => {
    @Entity('messages')
    class Message {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) text!: string;
      @enc.Column({ ...S }) varchar!: string;
      @enc.Column({ ...S }) int!: string;
      @enc.Column({ ...S }) comment!: string;
      @enc.Column({ ...S }) precision!: string;
      @enc.Column({ ...S }) time!: string;
      @Column({ type: 'varchar', length: 9, default: 'md', comment: 'c' }) format!: string;
      @Column({ type: 'int', default: 5 }) size!: number;
      @Column({
        type: isMysql ? 'varchar' : 'text',
        ...(isMysql ? { length: 9 } : {}),
        default: 'x',
      })
      long!: string;
      @Column({ type: isMysql ? 'double' : 'float', default: 1 }) weight!: number;
      @Column({
        type: isPostgres ? 'time with time zone' : 'varchar',
        ...(isPostgres ? {} : { length: 20 }),
        default: '10:00:00+00',
      })
      at!: string;
    }
    const { source } = await open([Message], enc.protect);
    const all = source.getRepository(Message);
    const words = { text: 'a', varchar: 'b', int: 'c', comment: 'd', precision: 'e', time: 'f' };
    await all.insert({ id: 1, ...words });
    expect(await all.findOneBy({ text: 'a', time: 'f' })).toMatchObject({
      ...words,
      ...{ format: 'md', size: 5, long: 'x' },
    });
    expect((await source.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
  });

  it('but the column itself still cannot have one', () => {
    const text = { name: 'text', hashColumn: 'textHash', context: 'a.text', spec: {} };
    const table = { name: 'a', columns: new Map([['text', text]]) };
    for (const [dialect, sql] of [
      ['postgres', `CREATE TABLE "a" ("id" int, "text" text DEFAULT 'x')`],
      ['postgres', `CREATE TABLE a (id int, text text DEFAULT 'x')`],
      ['postgres', `ALTER TABLE "a" ADD "text" text DEFAULT 'x'`],
      ['postgres', `ALTER TABLE a ADD text text DEFAULT 'x'`],
      ['postgres', `ALTER TABLE "a" ALTER COLUMN text SET DEFAULT 'x'`],
      ['postgres', `ALTER TABLE "a" ALTER text SET DEFAULT 'x'`],
      ['mysql', "ALTER TABLE `a` CHANGE `old` text longtext DEFAULT ('x')"],
      ['mysql', "ALTER TABLE `a` CHANGE COLUMN `old` text longtext DEFAULT ('x')"],
      ['mysql', "ALTER TABLE `a` MODIFY text longtext DEFAULT ('x')"],
    ]) {
      const schema = { dialect, tables: [table] } as unknown as Schema;
      expect(() => compile(sql, schema), sql).toThrow(/DEFAULT/);
    }
  });
});

describe('columns with the names of words of a lock', () => {
  it.skipIf(isSqlite)('do not stop the lock', async () => {
    @Entity('locks')
    class Lock {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) key!: string;
      @enc.Column({ ...S }) no!: string;
      @enc.Column({ ...S }) lock!: string;
      @enc.Column({ ...S }) mode!: string;
      @enc.Column({ ...S }) share!: string;
      @enc.Column({ ...S }) skip!: string;
      @enc.Column({ ...S }) nowait!: string;
      @enc.Column({ ...S }) of!: string;
    }
    const { source } = await open([Lock], enc.protect);
    const words = {
      key: 'a',
      no: 'b',
      lock: 'c',
      mode: 'd',
      share: 'e',
      skip: 'f',
      nowait: 'g',
      of: 'h',
    };
    await source.getRepository(Lock).insert({ id: 1, ...words });
    const modes = [
      ...['pessimistic_read', 'pessimistic_write'],
      ...(isPostgres ? ['for_no_key_update', 'for_key_share'] : []),
    ];
    await source.transaction(async (manager) => {
      for (const mode of modes) {
        for (const onLocked of [undefined, 'nowait', 'skip_locked']) {
          // Not known by every server in this form: MariaDB has no FOR SHARE.
          if (onLocked && !isPostgres) continue;
          const lock = { mode, ...(onLocked ? { onLocked } : {}) } as any;
          const found = await manager.findOne(Lock, { where: { key: 'a', no: 'b' }, lock });
          expect(found, `${mode} ${onLocked}`).toMatchObject(words);
          if (!isPostgres) continue;
          const ofTable = { ...lock, tables: ['locks'] };
          const query = { where: { of: 'h' }, lock: ofTable };
          expect(await manager.findOne(Lock, query), `${mode} of`).toMatchObject(words);
        }
      }
    });
  });
});

describe('old migrations of an ordinary column', () => {
  it.skipIf(isSqlite)('run on an empty database without protect()', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) email!: string;
    }
    // Made on another database, so that this one has no table of TypeORM yet.
    const dev = new DataSource({ ...(await emptyDatabase()), entities: [User] } as any);
    await enc.protect(closeLater(dev)).initialize();
    const { upQueries } = await dev.driver.createSchemaBuilder().log();
    const options = await emptyDatabase();
    class First1700000000000 {
      async up(runner: any) {
        await runner.query(
          "CREATE TABLE users (id int PRIMARY KEY, email varchar(99) NOT NULL DEFAULT 'x', UNIQUE (email))",
        );
      }
      async down() {}
    }
    class Second1700000000001 {
      async up(runner: any) {
        await runner.query('DROP TABLE users');
        for (const { query, parameters } of upQueries) await runner.query(query, parameters);
      }
      async down() {}
    }
    const migrations = [First1700000000000, Second1700000000001];
    const run = async (source: DataSource) => {
      await closeLater(source).initialize();
      return source.runMigrations();
    };
    const more = { ...options, migrations } as any;
    await expect(run(enc.protect(new DataSource({ ...more, entities: [User] })))).rejects.toThrow(
      /DEFAULT|UNIQUE/,
    );
    expect(await run(new DataSource({ ...more, entities: [User] }))).toHaveLength(2);
    const source = enc.protect(new DataSource({ ...options, entities: [User] } as any));
    await closeLater(source).initialize();
    await source.getRepository(User).insert({ id: 1, email: 'a' });
    expect(await source.getRepository(User).countBy({ email: 'a' })).toBe(1);
  });
});

describe('a loaded entity as a condition', () => {
  it('is refused with the right advice if a column is not searchable', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) email!: string;
      @enc.Column({ nullable: true }) ssn!: string | null;
    }
    @Entity('posts')
    class Post {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @ManyToOne(() => User) user!: User;
    }
    const { source, wire } = await open([User, Post], enc.protect);
    const [users, posts] = [source.getRepository(User), source.getRepository(Post)];
    await users.insert([
      { id: 1, email: 'a', ssn: 'READABLE' },
      { id: 2, email: 'b', ssn: null },
    ]);
    await posts.insert([
      { id: 1, user: { id: 1 } },
      { id: 2, user: { id: 2 } },
    ]);
    const [user, other] = await users.find({ order: { id: 'ASC' } });
    wire.length = 0;
    const find = posts.findBy({ user });
    await expect(find).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
    await expect(find).rejects.toThrow('{ user: { id: user.id } }');
    expect(wire).toEqual([]);
    expect(await posts.findBy({ user: { id: user.id } })).toEqual([{ id: 1 }]);
    if (other.ssn === null) delete (other as any).ssn;
    expect(await posts.findBy({ user: other })).toEqual([{ id: 2 }]);
    // Without the id it is an ordinary condition, and "searchable" is the right advice.
    await expect(posts.findBy({ user: { ssn: 'x' } })).rejects.toThrow(/searchable: true/);
    // Not a loaded entity: a condition that compares no value.
    expect(await posts.countBy({ user: { id: 1, ssn: Not(IsNull()) } })).toBe(1);
    expect(await posts.countBy({ user: { id: 1, ssn: IsNull() } })).toBe(0);
    // Here TypeORM compares only the id.
    expect(await posts.createQueryBuilder('p').where({ user }).getCount()).toBe(1);
    expect(await posts.save({ id: 1, user })).toMatchObject({ id: 1 });
    const change = posts.createQueryBuilder().update().set({ user: other }).where({ user });
    await change.execute();
    expect(await posts.countBy({ user: { id: 2 } })).toBe(2);
    await posts.update({ user: other }, { user });
    expect(await posts.countBy({ user: { id: 1 } })).toBe(2);
    await posts.delete({ user });
    expect(await posts.count()).toBe(0);
    expect(wire.filter((sent) => JSON.stringify(sent).includes('READABLE'))).toEqual([]);
  });
});

describe('STRAIGHT_JOIN of MySQL', () => {
  it('is seen after a condition as well', () => {
    const v = { name: 'v', hashColumn: 'vHash', context: 'user.v', spec: { searchable: true } };
    const table = { name: 'user', columns: new Map([['v', v]]) };
    const schema = { dialect: 'mysql', tables: [table] } as unknown as Schema;
    for (const source of ['user AS x', '(user AS x)', '(`user` x)', '((user))', '(c, user)']) {
      const sql = `SELECT 1 FROM b STRAIGHT_JOIN c ON c.id = b.id STRAIGHT_JOIN ${source} ON 1 = 1`;
      expect(() => compile(sql, schema), sql).toThrow();
    }
  });
});
