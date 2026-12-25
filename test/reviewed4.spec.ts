/** One test for every problem that the fourth independent review found. */
import 'reflect-metadata';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  Column,
  DataSource,
  Entity,
  Equal,
  In,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Raw,
  type DataSourceOptions,
} from 'typeorm';
import { compile, type Schema } from '../src/guard';
import { createEncryption, encryptionStatus } from '../src/index';
import {
  closeAll,
  closeLater,
  emptyDatabase,
  isMysql,
  isOld,
  isPostgres,
  isSqlite,
  open,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const S = { type: 'text', searchable: true, normalize: false } as const;
const U = { type: 'text', unique: true, normalize: false } as const;
const REFUSED = { code: 'ERR_TFE_UNSUPPORTED' };
afterAll(closeAll);

describe('a column with the name of its table', () => {
  @Entity('token')
  class Encrypted {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @enc.Column({ ...U }) token!: string;
    @Column({ type: 'varchar', length: 99 }) other!: string;
  }
  @Entity('token')
  class Ordinary {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @Column({ type: 'varchar', length: 99 }) token!: string;
    @enc.Column({ ...U }) other!: string;
  }

  it.each([
    ['encrypted', Encrypted],
    ['ordinary', Ordinary],
  ])('works if it is %s', async (_, entity: any) => {
    const { source, wire } = await open([entity], enc.protect);
    const all = source.getRepository<any>(entity);
    const row = await all.save({ id: 1, token: 'READABLE-1', other: 'READABLE-a' });
    row.token = 'READABLE-2';
    row.other = 'READABLE-b';
    await all.save(row);
    expect(await all.findOneBy({ token: 'READABLE-2' })).toMatchObject({ other: 'READABLE-b' });
    expect((await all.update(row.id, { token: 'READABLE-3' })).affected ?? 1).toBe(1);
    await all.update({ token: 'READABLE-3' }, { other: 'READABLE-c' });
    await all.upsert({ id: row.id, token: 'READABLE-4', other: 'READABLE-d' }, ['id']);
    expect(await all.find()).toEqual([{ id: row.id, token: 'READABLE-4', other: 'READABLE-d' }]);
    await all.createQueryBuilder().update().set({ token: 'READABLE-5' }).where('id > 0').execute();
    expect(await all.countBy({ token: 'READABLE-5' })).toBe(1);
    await all.delete({ token: 'READABLE-5' });
    expect(await all.count()).toBe(0);
    const [encrypted, ordinary] = entity === Encrypted ? ['1234', 'abcd'] : ['abcd', '1234'];
    for (const end of encrypted) expect(JSON.stringify(wire)).not.toContain(`READABLE-${end}`);
    expect(ordinary).toHaveLength(4);
  });

  it('is the column, and not the whole row, for the database too', async () => {
    const { source } = await open([Ordinary], enc.protect);
    await source.getRepository(Ordinary).save({ id: 1, token: 'x', other: 'y' });
    expect(await source.query('SELECT token FROM token')).toEqual([{ token: 'x' }]);
  });

  it('but a whole row is still refused', async () => {
    const { source } = await open([Ordinary], enc.protect);
    for (const sql of ['SELECT t FROM token t', 'SELECT id FROM token t WHERE t IS NULL']) {
      await expect(source.query(sql)).rejects.toMatchObject(REFUSED);
    }
  });
});

describe('a column with a comment', () => {
  const make = (comment: string) => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int', comment }) id!: number;
      @enc.Column({ ...S, comment }) email!: string;
      @Column({ type: 'varchar', length: 9, nullable: true, comment }) name!: string | null;
    }
    return Person;
  };

  it('can be created', async () => {
    // The text names the table and a column, and has a quote, a semicolon and SQL.
    const Person = make("people's email; DROP TABLE people");
    const { source } = await open([Person], enc.protect);
    await source.getRepository(Person).insert({ id: 1, email: 'a' });
    expect(await source.getRepository(Person).countBy({ email: 'a' })).toBe(1);
    expect((await source.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
  });

  it.runIf(isPostgres)('but nothing else can follow in the same text', async () => {
    const { source } = await open([make('x')], enc.protect);
    for (const more of [
      'SELECT email FROM people',
      `COMMENT ON TABLE "people" IS 'a' SELECT email FROM people`,
      `COMMENT ON TABLE "people" IS 'a'; SELECT email FROM people`,
      `SELECT email FROM people; COMMENT ON TABLE "people" IS 'a'`,
    ]) {
      const sql = `CREATE TABLE copy (id int); ${more}`;
      await expect(source.query(sql), more).rejects.toMatchObject(REFUSED);
    }
  });
});

describe('a parameter of a search that is also used alone', () => {
  @Entity('users')
  class User {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @enc.Column({ ...S }) email!: string;
    @Column({ type: 'varchar', length: 50, nullable: true }) name!: string | null;
  }
  @Entity('posts')
  class Post {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @ManyToOne(() => User) author!: User;
  }
  const start = async () => {
    const opened = await open([User, Post], enc.protect);
    const users = opened.source.getRepository(User);
    await users.insert({ id: 1, email: 'READABLE', name: 'n' });
    await opened.source.getRepository(Post).insert({ id: 1, author: { id: 1 } });
    opened.wire.length = 0;
    return { ...opened, users };
  };
  const e = 'READABLE';

  it('is refused before it is sent', async () => {
    const { source, wire, users } = await start();
    const query = (text: string, more = {}) =>
      users
        .createQueryBuilder('u')
        .where(text, { e, ...more })
        .getMany();
    const all: Record<string, () => Promise<unknown>> = {
      'is null': () => query('(:e IS NULL OR u.email = :e)'),
      'is null, after': () => query('u.email = :e OR :e IS NULL'),
      cast: () => query('(CAST(:e AS char(20)) IS NULL OR u.email = :e)'),
      ...(isMysql && {
        'two bars': () => query('((u.email = :e) || :e IS NULL)'),
        xor: () => query('((u.email = :e) XOR :e IS NULL)'),
        'two ands': () => query('((u.email = :e) && :e IS NOT NULL)'),
      }),
      empty: () => query("(:e = '' OR u.email = :e)"),
      'reversed empty': () => query("('' = :e OR u.email = :e)"),
      function: () => query('LENGTH(:e) > 1 AND u.email = :e'),
      nested: () => query('(((:e) IS NULL) OR (u.email = :e))'),
      not: () => query('NOT (:e IS NOT NULL) OR u.email = :e'),
      list: () => query('(:l IS NULL OR u.email IN (:...l))', { l: [e, 'b'] }),
      case: () => query('CASE WHEN :e IS NULL THEN 1 ELSE 2 END = 1 OR u.email = :e'),
      join: () =>
        source
          .getRepository(Post)
          .createQueryBuilder('p')
          .innerJoinAndSelect('p.author', 'u', '(:e IS NULL OR u.email = :e)', { e })
          .getMany(),
      select: () =>
        users.createQueryBuilder('u').addSelect(':e', 'x').where('u.email = :e', { e }).getMany(),
      Raw: () => users.findBy({ email: Raw((a) => `(${a} = :e OR :e IS NULL)`, { e }) }),
    };
    for (const [name, run] of Object.entries(all)) {
      const error: any = await run().then(
        () => 'no error',
        (caught: unknown) => caught,
      );
      expect(error, name).toMatchObject(REFUSED);
      expect(error.message, name).not.toContain(e);
      expect(JSON.stringify(wire), name).not.toContain(e);
    }
  });

  it('is refused also without a value, not only once there is one', async () => {
    const { users } = await start();
    const query = users.createQueryBuilder('u').where('(:e IS NULL OR u.email = :e)', { e: null });
    await expect(query.getMany()).rejects.toMatchObject(REFUSED);
  });

  it('is refused in SQL of the application', async () => {
    const { source, wire } = await start();
    if (!isPostgres) return; // the others have no way to use a parameter twice
    for (const sql of [
      'SELECT id FROM users WHERE $1 IS NULL OR email = $1',
      'SELECT id, $1::text AS q FROM users WHERE email = $1',
    ]) {
      await expect(source.query(sql, [e]), sql).rejects.toMatchObject(REFUSED);
    }
    expect(JSON.stringify(wire)).not.toContain(e);
  });

  it.runIf(isOld && !isPostgres)('is not confused by a parameter without a name', async () => {
    const { source } = await start();
    // TypeORM 0.3 puts these first. The value is by chance the name of the other one.
    const text = 'SELECT id FROM users WHERE ? IS NULL OR email = :e';
    const [sql, params] = (source.driver as any).escapeQueryWithParameters(text, { e }, { 0: 'e' });
    expect(await source.query(sql, params)).toEqual([{ id: 1 }]);
  });

  it.runIf(isPostgres)('but not if the other use is a value to write', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S, nullable: true }) email!: string | null;
      @Column({ type: 'text' }) name!: string;
    }
    const { source } = await open([Person], enc.protect);
    const people = source.getRepository(Person);
    await people.insert({ id: 1, email: e, name: 'old' });
    await source.query(
      `INSERT INTO people (id, name) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET name = 'new' WHERE people.email = $1`,
      [e],
    );
    expect(await people.find()).toEqual([{ id: 1, email: e, name: 'new' }]);
  });

  it('but other parameters, and other columns, are fine', async () => {
    const { users } = await start();
    const count = (text: string, params: object) =>
      users.createQueryBuilder('u').where(text, params).getCount();
    // The value of :all is by chance the same.
    expect(await count("(:all = 'x' OR u.email = :e)", { all: e, e })).toBe(1);
    expect(await count("(CAST(:all AS char(9)) = 'x' OR u.email = :e)", { all: 'x', e })).toBe(1);
    // Written in other ways by TypeORM: a boolean, a number, a date, a list.
    const others = { b: true, n: 7, d: new Date(0), l: ['p', 'q'] };
    const text = "(:b = :b AND :n = 7 AND :d = :d AND 'p' IN (:...l) AND u.email = :e)";
    if (!isPostgres) expect(await count(text, { ...others, e })).toBe(1);
    const mixed = users.createQueryBuilder('u').where(`(:e IS NULL OR ${text})`, { ...others, e });
    if (!isPostgres) await expect(mixed.getCount()).rejects.toMatchObject(REFUSED);
    // Compared with an ordinary column: a search box over two columns.
    expect(await count('(u.name = :q OR u.email = :q)', { q: e })).toBe(1);
    expect(await count('(LOWER(u.name) LIKE LOWER(:q) OR u.email = :q)', { q: e })).toBe(1);
    expect(await count('(u.name IN (:...q) OR u.email IN (:...q))', { q: [e, 'x'] })).toBe(1);
    expect(await count("(COALESCE(u.name, :q) = 'y' OR u.email = :q)", { q: e })).toBe(1);
    expect(await count('u.email = :e AND u.email = :e', { e })).toBe(1);
    expect(await count("(:e BETWEEN 'A' AND u.name OR u.email = :e)", { e })).toBe(1);
    expect(await users.find({ where: { email: Equal(e) }, take: 1 })).toHaveLength(1);
  });
});

describe('a big statement', () => {
  it('is checked in a time that grows with its length, not with its square', () => {
    const spec = { searchable: true };
    const email = { name: 'email', hashColumn: 'emailHash', context: 'users.email', spec };
    const table = { name: 'users', columns: new Map([['email', email]]) };
    const schema = { dialect: 'mysql', tables: [table] } as unknown as Schema;
    const list = (text: string, length: number): string => Array(length).fill(text).join(', ');
    const head = 'SELECT id FROM users WHERE email = ? AND';
    for (const sql of [
      `INSERT INTO users(id, email, name) VALUES ${list('(?, ?, ?)', 20_000)}`,
      `${head} id IN (${list('?', 60_000)})`,
      `${head} ? IN (${list('?', 60_000)})`,
      `${head} (${Array(10_000).fill('(id = ? OR name = ?)').join(' OR ')})`,
    ]) {
      const start = performance.now();
      compile(sql, schema);
      // Normally below 0.2 seconds. With the square it takes minutes.
      expect(performance.now() - start, sql.slice(0, 60)).toBeLessThan(20_000);
    }
  }, 240_000);
});

describe('names that are words of SQL', () => {
  // Words of SQL that TypeORM or its drivers write, and that can be a column.
  const NAMES = (
    'select from where and or not on having when then else end case as in is null default distinct ' +
    'all any some exists between like ilike group order by limit offset fetch for update set insert ' +
    'into values delete returning join left right inner outer full cross natural using union with ' +
    'conflict do nothing duplicate asc desc nulls first last only table explain replace merge ignore ' +
    'share skip locked nowait of over partition key count text excluded row primary unique index ' +
    'check references column constraint comment generated always stored type cast true false'
  ).split(' ');

  /** Every name is a column of a table of its own, all in one data source. */
  const run = async (encrypted: boolean): Promise<Record<string, unknown>> => {
    const entities = NAMES.map((name, i) => {
      class Row {
        id!: number;
        v!: string;
      }
      PrimaryGeneratedColumn()(Row.prototype, 'id');
      const column = encrypted
        ? enc.Column({ ...U, name })
        : Column({ type: 'varchar', length: 99, unique: true, name });
      column(Row.prototype, 'v');
      Entity(`t${i}`)(Row);
      return Row;
    });
    const { source } = await open(entities, encrypted ? enc.protect : undefined);
    const found: Record<string, unknown> = {};
    for (const [i, name] of NAMES.entries()) {
      const all = source.getRepository<any>(entities[i]);
      const steps: Record<string, () => Promise<unknown>> = {
        save: () => all.save([{ v: 'a' }, { v: 'b' }, { v: 'c' }]),
        find: () => all.find({ order: { id: 'DESC' } }),
        page: () => all.findAndCount({ order: { id: 'ASC' }, take: 1, skip: 1 }),
        findBy: () => all.findBy({ v: 'a' }),
        in: () => all.find({ where: { v: In(['a', 'c']) }, order: { id: 'ASC' } }),
        count: () => all.countBy({ v: 'a' }),
        exists: () => all.existsBy({ v: 'zz' }),
        update: async () => {
          await all.update({ v: 'a' }, { v: 'a2' });
          return all.findOneBy({ v: 'a2' });
        },
        upsert: async () => {
          await all.upsert([{ v: 'b' }, { v: 'd' }], ['v']);
          return all.count();
        },
        upsertId: async () => {
          await all.upsert({ id: 1, v: 'a3' }, ['id']);
          return all.findOneBy({ id: 1 });
        },
        changed: async () => {
          const row = await all.findOneByOrFail({ id: 1 });
          row.v = 'a4';
          await all.save(row);
          return all.findOneBy({ v: 'a4' });
        },
        delete: async () => {
          await all.delete({ v: 'a4' });
          return all.find({ select: { v: true }, where: { v: In(['b', 'c']) }, order: { id: 1 } });
        },
      };
      for (const [step, work] of Object.entries(steps)) {
        found[`${name} ${step}`] = await work().catch((error: Error) => `ERROR ${error.message}`);
      }
    }
    return found;
  };

  it('give the same results as without encryption', async () => {
    const plain = await run(false);
    const encrypted = await run(true);
    const wrong = Object.keys(plain).filter(
      (step) =>
        !String(plain[step]).startsWith('ERROR') &&
        JSON.stringify(plain[step]) !== JSON.stringify(encrypted[step]),
    );
    expect(wrong.map((step) => `${step}: ${JSON.stringify(encrypted[step])}`)).toEqual([]);
    // Otherwise this test would prove nothing.
    const failed = Object.values(plain).filter((value) => String(value).startsWith('ERROR'));
    expect(failed.length).toBeLessThan(NAMES.length);
  }, 240_000);

  it.runIf(isMysql)('do not switch off the check of INSERT IGNORE', async () => {
    @Entity('a')
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) ignore!: string;
    }
    const { source } = await open([A], enc.protect);
    const insert = source.query('INSERT IGNORE INTO a (id) VALUES (1)');
    await expect(insert).rejects.toMatchObject(REFUSED);
  });

  /** The database is the judge: what the guard lets pass must not reach the column. */
  it('are still columns where the database reads them so without quotes', async () => {
    const entities = [...NAMES, 'email'].map((name, i) => {
      class Row {
        id!: number;
        v!: string;
      }
      PrimaryColumn({ type: 'int' })(Row.prototype, 'id');
      enc.Column({ ...S, name })(Row.prototype, 'v');
      Entity(`t${i}`)(Row);
      return Row;
    });
    const { source } = await open(entities, enc.protect);
    const { createQueryRunner } = Object.getPrototypeOf(source.driver);
    const unguarded = createQueryRunner.call(source.driver, 'master');
    const hole: string[] = [];
    let refused = 0;
    for (const [i, name] of [...NAMES, 'email'].entries()) {
      const table = `t${i}`;
      await source.getRepository<any>(entities[i]).insert({ id: 1, v: 'a' });
      for (const sql of [
        `SELECT id FROM ${table} WHERE ${name} = 'x'`,
        `SELECT id FROM ${table} WHERE 'x' = ${name}`,
        `SELECT id FROM ${table} WHERE NOT ${name} = 'x'`,
        `SELECT id FROM ${table} WHERE (${name}) = 'x'`,
        `SELECT id FROM ${table} WHERE id = 1 AND ${name} > 'x'`,
        `SELECT id FROM ${table} WHERE id = 1 OR ${name} IN ('x')`,
        `SELECT id FROM ${table} WHERE lower(${name}) = 'x'`,
        `SELECT id FROM ${table} WHERE 'x' LIKE ${name}`,
        `SELECT id FROM ${table} WHERE 'x' BETWEEN 'a' AND ${name}`,
        `SELECT id FROM ${table} WHERE ${table}.${name} = 'x'`,
        `SELECT id FROM ${table} ORDER BY ${name}`,
        `SELECT id FROM ${table} ORDER BY id, ${name} DESC`,
        `SELECT ${name} AS b FROM ${table} GROUP BY ${name}`,
        `SELECT CASE WHEN ${name} = 'x' THEN 1 ELSE 2 END AS c FROM ${table}`,
        `SELECT CASE ${name} WHEN 'x' THEN 1 ELSE 2 END AS c FROM ${table}`,
        `SELECT CASE WHEN id = 2 THEN 'x' WHEN ${name} = 'x' THEN 'y' END AS c FROM ${table}`,
        `SELECT CASE WHEN id = 2 THEN 'x' ELSE lower(${name}) END AS c FROM ${table}`,
        `SELECT ALL lower(${name}) AS c FROM ${table}`,
        `SELECT ALL ${name} = 'x' AS c FROM ${table}`,
        `SELECT DISTINCT ${name} = 'x' AS c FROM ${table}`,
        `SELECT id, ${name} = 'x' AS c FROM ${table}`,
        `SELECT id FROM ${table} WHERE 'x' NOT LIKE ${name}`,
        `SELECT id FROM ${table} WHERE 'x' NOT BETWEEN ${name} AND 'z'`,
        `SELECT id FROM ${table} WHERE ${name} IS NULL OR ${name} = 'x'`,
        `SELECT id FROM ${table} WHERE CASE WHEN id = 1 THEN 1 END = 1 AND ${name} = 'x'`,
        `SELECT count(*) AS c FROM ${table} HAVING max(${name}) = 'x'`,
        `SELECT max(${name}) AS m FROM ${table}`,
        // The same without an operator, which would already show that it is a value.
        `SELECT id FROM ${table} WHERE NOT ${name} IN ('x')`,
        `SELECT id FROM ${table} WHERE NOT ${name} LIKE 'x'`,
        `SELECT CASE WHEN ${name} IN ('x') THEN 1 ELSE 2 END AS c FROM ${table}`,
        `SELECT ALL ${name} IN ('x') AS c FROM ${table}`,
        ...(isPostgres
          ? [
              `SELECT DISTINCT ON (id) ${name} = 'x' AS c FROM ${table}`,
              `SELECT DISTINCT ON (id) ${name} IN ('x') AS c FROM ${table}`,
            ]
          : []),
        ...(isMysql
          ? [
              `SELECT HIGH_PRIORITY ${name} = 'x' AS c FROM ${table}`,
              `SELECT SQL_NO_CACHE ${name} IN ('x') AS c FROM ${table}`,
              `SELECT SQL_BIG_RESULT SQL_NO_CACHE ${name} LIKE 'x' AS c FROM ${table}`,
              `SELECT HIGH_PRIORITY NOT ${name} LIKE 'x' AS c FROM ${table}`,
              `SELECT id FROM ${table} WHERE - ${name} = 1`,
              `SELECT id FROM ${table} WHERE ! ${name}`,
            ]
          : []),
        `UPDATE ${table} SET ${name} = 'x'`,
        `UPDATE ${table} SET id = 1, ${name} = 'x'`,
      ]) {
        const isAccepted = await source.query(sql).then(
          () => true,
          (error: any) => {
            if (error.code === REFUSED.code) refused++;
            return false; // or the database does not understand it
          },
        );
        // "null", "true" and "false" are values.
        if (!isAccepted || ['null', 'true', 'false'].includes(name)) continue;
        const [first] = await unguarded.query(`SELECT * FROM ${table}`);
        hole.push(`${sql} -> ${JSON.stringify(first[name])}`);
      }
    }
    expect(hole).toEqual([]);
    expect(refused).toBeGreaterThan(300);
  }, 240_000);
});

describe('what a value is bound to', () => {
  it('does not depend on the option entityPrefix', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) email!: string;
    }
    const withPrefix = await open([User], enc.protect, { entityPrefix: 'app_' });
    const without = await open([User], enc.protect);
    await withPrefix.source.getRepository(User).insert({ id: 1, email: 'a' });
    const [{ email }] = await withPrefix.source.query('SELECT email FROM app_users');
    expect(email).toMatch(/^tfe1[.]/);
    // Past the guard, as a copy of the database would do it.
    const plain = closeLater(
      new DataSource({ ...without.options, entities: [], logging: false } as any),
    );
    if (isSqlite) return; // a database in memory cannot be opened twice
    await plain.initialize();
    await plain.query(`INSERT INTO users (id, email) VALUES (1, '${email}')`);
    expect(await without.source.getRepository(User).findBy({ email: 'a' })).toEqual([
      { id: 1, email: 'a' },
    ]);
  });
});

describe('an ordinary table', () => {
  @Entity('users')
  class User {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @enc.Column({ ...S }) email!: string;
  }
  @Entity('audit')
  class Audit {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @Column({ type: isPostgres ? 'jsonb' : 'simple-json' }) payload!: unknown;
  }

  it.runIf(isPostgres)('can be searched by JSON that looks like an entity', async () => {
    const { source } = await open([User, Audit], enc.protect);
    const audit = source.getRepository(Audit);
    const payload = { id: 1, email: 'a@b' };
    await audit.insert({ id: 1, payload });
    expect(await audit.countBy({ payload } as any)).toBe(1);
    expect(await audit.countBy({ payload: Equal({ ...payload }) } as any)).toBe(1);
    await audit.update({ payload } as any, { payload: { id: 2, email: 'c@d' } } as any);
    expect(await audit.findOneBy({ id: 1 })).toEqual({ id: 1, payload: { id: 2, email: 'c@d' } });
    // In a text it can be a mistake: "author = :user" with a whole user.
    const p = { ...payload };
    const text = audit.createQueryBuilder('l').where('l.payload @> :p', { p });
    await expect(text.getCount()).rejects.toMatchObject(REFUSED);
  });
});

describe('two search keys', () => {
  it('refuse orIgnore() as they refuse upsert()', async () => {
    const make = (searchKey: Buffer | Buffer[]) => {
      const one = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey });
      @Entity('people')
      class Person {
        @PrimaryGeneratedColumn() id!: number;
        @one.Column({ ...U }) email!: string;
      }
      return { one, Person };
    };
    const { one, Person } = make([key(8), key(9)]);
    const { source } = await open([Person], one.protect);
    const insert = source
      .createQueryBuilder()
      .insert()
      .into(Person)
      .values({ email: 'a' })
      .orIgnore();
    await expect(insert.execute()).rejects.toMatchObject(REFUSED);
    const single = make(key(9));
    const other = await open([single.Person], single.one.protect);
    const again = () =>
      other.source.createQueryBuilder().insert().into(single.Person).values({ email: 'a' });
    await again().orIgnore().execute();
    await again().orIgnore().execute();
    expect(await other.source.getRepository(single.Person).count()).toBe(1);
  });
});

describe('small things', () => {
  it('one warning does not hide another one about the same column', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      const options = await emptyDatabase();
      if (isSqlite) return; // needs a second data source on the same data
      const make = (searchKey: Buffer, searchable: boolean) => {
        const one = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey });
        @Entity('hidden_warning')
        class Row {
          @PrimaryColumn({ type: 'int' }) id!: number;
          @one.Column({ type: 'text', ...(searchable ? { searchable, normalize: false } : {}) })
          v!: string;
        }
        return { Row, one };
      };
      const start = async (searchKey: Buffer, searchable: boolean) => {
        const { Row, one } = make(searchKey, searchable);
        const source = closeLater(
          one.protect(
            new DataSource({ ...options, entities: [Row], synchronize: true } as DataSourceOptions),
          ),
        );
        await source.initialize();
        return { source, all: source.getRepository(Row), Row };
      };
      const codes = () => emit.mock.calls.map(([, more]: any) => more?.code);
      const first = await start(key(9), false);
      await first.all.insert({ id: 1, v: 'a' });
      const second = await start(key(9), true);
      await second.all.findBy({ v: 'a' });
      await second.all.insert({ id: 2, v: 'b' });
      expect(codes()).toContain('TFE_KEY005');
      expect(codes()).not.toContain('TFE_KEY002');
      const third = await start(key(7), true);
      await third.all.find();
      expect(codes()).toContain('TFE_KEY002');
      expect(await encryptionStatus(third.source, third.Row)).toMatchObject({
        v: { withoutHash: 1, otherSearchKey: 1 },
      });
    } finally {
      emit.mockRestore();
    }
  });

  it('a column can have a letter that becomes two in lower case', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) İx!: string;
    }
    const { source } = await open([Person], enc.protect);
    await source.getRepository(Person).insert({ id: 1, İx: 'a' });
    expect(await source.getRepository(Person).countBy({ İx: 'a' })).toBe(1);
  });
});
