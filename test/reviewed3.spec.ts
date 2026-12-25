/** One test for every problem that the third independent review found. */
import 'reflect-metadata';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Brackets,
  Column,
  DataSource,
  Entity,
  Equal,
  In,
  ManyToOne,
  Not,
  OneToMany,
  PrimaryColumn,
  type DataSourceOptions,
} from 'typeorm';
import { createEncryption, encryptionStatus, reencrypt } from '../src/index';
import { closeAll, closeLater, isMysql, isPostgres, isSqlite, open } from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const S = { searchable: true, normalize: false } as const;
const p = isPostgres ? '$1' : '?';
const q = (name: string): string => (isMysql ? `\`${name}\`` : `"${name}"`);
const REFUSED = { code: 'ERR_TFE_UNSUPPORTED' };
afterAll(closeAll);

@Entity('users')
class User {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @enc.Column({ ...S }) email!: string;
  @Column({ type: 'varchar', length: 50, nullable: true }) name!: string | null;
  @OneToMany(() => Post, (post) => post.author) posts!: Post[];
}
@Entity('posts')
class Post {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @ManyToOne(() => User, (user) => user.posts) author!: User;
}
@Entity('comments')
class Comment {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @Column({ type: 'varchar', length: 50, nullable: true }) users!: string | null;
  @ManyToOne(() => Post) post!: Post;
}
const start = async () => {
  const opened = await open([User, Post, Comment], enc.protect);
  const { source, wire } = opened;
  await source.getRepository(User).insert([
    { id: 1, email: 'READABLE', name: 'b' },
    { id: 2, email: 'OTHER', name: 'a' },
    { id: 3, email: 'THIRD', name: null },
  ]);
  await source.getRepository(Post).insert({ id: 1, author: { id: 1 } });
  await source.getRepository(Comment).insert({ id: 1, post: { id: 1 } });
  wire.length = 0;
  return opened;
};

describe('a whole entity in a condition', () => {
  const isRefused = async (wire: unknown[], all: (() => unknown)[]): Promise<void> => {
    for (const [i, run] of all.entries()) {
      const error: any = await (async () => run())().then(
        () => 'no error',
        (caught: unknown) => caught,
      );
      expect(error, `case ${i}`).toMatchObject(REFUSED);
      expect(inspect(error, { depth: 10 })).not.toContain('READABLE');
    }
    expect(JSON.stringify(wire)).not.toContain('READABLE');
  };

  it('is refused if a relation of it has encrypted columns', async () => {
    const { source, wire } = await start();
    const relations = { author: { posts: true } };
    const [post] = await source.getRepository(Post).find({ relations });
    post.author.posts[0] = post; // a circle
    const comments = source.getRepository(Comment);
    const lazy = { id: 1, __author__: post.author };
    wire.length = 0;
    await isRefused(wire, [
      () => comments.findBy({ post: Equal(post) }),
      () => comments.findBy({ post: Not(post) }),
      () => comments.findBy({ post: In([post]) }),
      () => comments.findBy({ post: Equal(lazy as any) }),
      () => comments.existsBy({ post: Equal(post) }),
      // Plain objects, so that only the names of the columns tell what they are.
      () => comments.findBy({ post: Equal({ author: { email: 'READABLE' } } as any) }),
      () => comments.findOneByOrFail({ post: Equal(post) }),
      () => comments.update({ post: Equal(post) } as any, { users: 'x' }),
      () => comments.createQueryBuilder('c').where('c.post = :post', { post }).getMany(),
      () => source.query(`SELECT id FROM comments WHERE id = ${p}`, [{ any: [post] }]),
    ]);
    expect(await comments.countBy({ post: { id: post.id } })).toBe(1);
    await comments.save({ id: 2, post });
    expect(await comments.countBy({ post: { id: post.id } })).toBe(2);
  });

  it('is refused inside of Brackets and subqueries, also a plain object', async () => {
    const { source, wire } = await start();
    const author = { id: 1, email: 'READABLE' } as User;
    const posts = source.getRepository(Post);
    const builder = () => posts.createQueryBuilder('p');
    const brackets = (value: object) => new Brackets((b) => b.where({ author: value }));
    await isRefused(wire, [
      () =>
        builder()
          .where({ author: Equal(author) })
          .getMany(),
      () =>
        builder()
          .where(brackets(Equal(author)))
          .getMany(),
      () =>
        builder()
          .where(brackets(Equal(author)))
          .getOneOrFail(),
      // Without an id, only the condition tells that it is an entity.
      () =>
        builder()
          .where(brackets(Equal({ email: 'READABLE' })))
          .getMany(),
      () =>
        builder()
          .where('1 = 1')
          .andWhere(new Brackets((b) => b.where(brackets(Not(author)))))
          .getMany(),
      () =>
        builder()
          .update()
          .set({ id: 9 })
          .where(brackets(Equal(author)))
          .execute(),
      () =>
        builder()
          .where((b) => {
            const sub = b.subQuery().select('x.id').from(Post, 'x');
            return `p.id IN ${sub.where({ author: Equal(author) }).getQuery()}`;
          })
          .getMany(),
    ]);
    await isRefused(wire, [
      () => builder().where('p.author = :author', { author }).getMany(),
      () => builder().where('p.author = :author').setParameter('author', author).getMany(),
      () => builder().innerJoin('p.author', 'a', 'a.id = :author', { author }).getMany(),
      () =>
        builder()
          .where('p.author IN (:...authors)', { authors: [author] })
          .getMany(),
    ]);
    expect(
      await builder()
        .where(brackets({ id: 1 }))
        .getCount(),
    ).toBe(1);
  });
});

describe.skipIf(isSqlite)('an entity that names the default schema or database', () => {
  it('can be written again with a new key', async () => {
    const { source: empty, options } = await open([]);
    const place = isMysql ? { database: empty.driver.database } : { schema: 'public' };
    @Entity('people', place)
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) email!: string;
    }
    const source = closeLater(
      enc.protect(new DataSource({ ...options, entities: [Person] } as DataSourceOptions)),
    );
    await source.initialize();
    await source.getRepository(Person).insert({ id: 1, email: 'a' });
    expect(await reencrypt(source, Person)).toMatchObject({ scanned: 1, done: true });
    expect((await encryptionStatus(source, Person)).email.values).toBe(1);
  });

  it('also if two entities write the name of the table in two ways', async () => {
    const { source: empty, options } = await open([]);
    const place = isMysql ? { database: empty.driver.database } : { schema: 'public' };
    const make = (where: object) => {
      @Entity('people', where)
      class Person {
        @PrimaryColumn({ type: 'int' }) id!: number;
        @enc.Column({ ...S, context: 'people.email' }) email!: string;
      }
      return Person;
    };
    const both = [make({}), make(place)];
    const source = closeLater(
      enc.protect(
        new DataSource({ ...options, entities: both, synchronize: false } as DataSourceOptions),
      ),
    );
    const first = closeLater(
      enc.protect(new DataSource({ ...options, entities: [both[0]] } as DataSourceOptions)),
    );
    await first.initialize(); // creates the table
    await source.initialize();
    await source.getRepository(both[1]).insert({ id: 1, email: 'a' });
    for (const entity of both) {
      expect(await source.getRepository(entity).countBy({ email: 'a' })).toBe(1);
      expect(await reencrypt(source, entity)).toMatchObject({ scanned: 1, done: true });
    }
  });
});
describe('changes of the entity', () => {
  const evo = (make: (enc_: typeof enc) => Record<string, PropertyDecorator>) => {
    class Evo {
      id!: number;
    }
    PrimaryColumn({ type: 'int' })(Evo.prototype, 'id');
    for (const [name, column] of Object.entries(make(enc))) column(Evo.prototype, name);
    Entity('evo')(Evo);
    return Evo as any;
  };
  /** The same database with other entities. SQLite in the process has only one connection. */
  const next = async (source: DataSource, entity: any): Promise<void> => {
    source.setOptions({ entities: [entity] });
    await (source as any).buildMetadatas();
  };

  it('a searchable column can be removed', async () => {
    const Before = evo(() => ({
      old: enc.Column({ type: 'text', ...S, nullable: true }),
      kept: enc.Column({ type: 'text', ...S }),
    }));
    const After = evo(() => ({ kept: enc.Column({ type: 'text', ...S }) }));
    const { source } = await open([Before], enc.protect);
    await source.getRepository(Before).insert({ id: 1, old: 'a', kept: 'b' });
    await next(source, After);
    const plan = await source.driver.createSchemaBuilder().log();
    expect(plan.upQueries.length).toBeGreaterThan(0);
    await source.synchronize();
    expect(await source.getRepository(After).findBy({ kept: 'b' })).toEqual([{ id: 1, kept: 'b' }]);
    expect((await source.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
  });

  it('only the property can be renamed', async () => {
    const Before = evo(() => ({ email: enc.Column({ type: 'text', ...S }) }));
    const After = evo(() => ({ mail: enc.Column({ type: 'text', ...S, name: 'email' }) }));
    const { source } = await open([Before], enc.protect);
    await source.getRepository(Before).insert({ id: 1, email: 'a' });
    await next(source, After);
    await source.synchronize();
    expect(await source.getRepository(After).findBy({ mail: 'a' })).toEqual([{ id: 1, mail: 'a' }]);
  });

  it.each([true, false])('a column can be renamed (searchable: %s)', async (searchable) => {
    const options = searchable ? S : {};
    const Before = evo(() => ({ email: enc.Column({ type: 'text', ...options }) }));
    const After = evo(() => ({
      mail: enc.Column({ type: 'text', ...options, context: 'evo.email' }),
    }));
    const { source } = await open([Before], enc.protect);
    await source.getRepository(Before).insert({ id: 1, email: 'a' });
    await next(source, After);
    // As in the README.
    const runner = source.createQueryRunner();
    if (searchable) await runner.dropColumn('evo', 'emailHash');
    await runner.renameColumn('evo', 'email', 'mail');
    if (!isSqlite) await runner.release();
    await source.synchronize(); // what migration:generate writes
    const rows = source.getRepository(After);
    expect(await rows.find()).toEqual([{ id: 1, mail: 'a' }]);
    if (searchable) expect(await rows.countBy({ mail: 'a' })).toBe(1);
    expect((await source.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
  });
});

describe('sorting by a calculation with ordinary columns', () => {
  it.each([
    ["COALESCE(u.name, 'zz')", [2, 1, 3]],
    ['CASE WHEN u.id = 2 THEN 0 ELSE 1 END', [2, 1, 3]],
    ['u.id * 2', [1, 2, 3]],
  ])('works: %s', async (order, ids) => {
    const { source } = await start();
    const builder = source.getRepository(User).createQueryBuilder('u');
    const rows = await builder.orderBy(order).addOrderBy('u.id').getMany();
    expect(rows.map(({ id }) => id)).toEqual(ids);
  });

  it.each(['2', '(2)', '+2 DESC', '1, 2', 'name, 2', '2, name', "name || '', 2"])(
    'a position is refused: ORDER BY %s',
    async (order) => {
      const { source } = await start();
      const sql = `SELECT id, email, name FROM users ORDER BY ${order}`;
      await expect(source.query(sql)).rejects.toMatchObject(REFUSED);
    },
  );

  it.runIf(isPostgres)('DISTINCT ON compares only its own columns', async () => {
    const { source } = await start();
    const builder = () => source.getRepository(User).createQueryBuilder('u');
    const rows = await builder().distinctOn(['u.name']).orderBy('u.name').getMany();
    expect(rows.map(({ email }) => email)).toEqual(['OTHER', 'READABLE', 'THIRD']);
    await expect(builder().distinctOn(['u.email']).getMany()).rejects.toMatchObject(REFUSED);
  });
});

describe('SQL that hides a column or a value', () => {
  const hash = q('emailHash');
  const cases: [string, unknown[], boolean][] = [
    [`SELECT id FROM users u(id, mail) WHERE mail = $1`, ['READABLE'], isPostgres],
    [`SELECT id FROM users AS u(id, mail, n) WHERE mail = $1`, ['READABLE'], isPostgres],
    [`SELECT p.id FROM posts p JOIN users x(id, mail) ON x.mail = $1`, ['READABLE'], isPostgres],
    [`SELECT id FROM (SELECT id, ${hash} AS h FROM users) s WHERE h = ${p}`, ['READABLE'], true],
    [`ALTER TABLE users MODIFY email longtext DEFAULT ('READABLE')`, [], isMysql],
    [`ALTER TABLE users ALTER COLUMN email SET DEFAULT 'READABLE'`, [], isPostgres],
    [`UPDATE users SET ? WHERE id = 1`, [{ email: 'READABLE' }], isMysql],
    [`SELECT id FROM users WHERE ?`, [{ email: 'READABLE' }], isMysql],
    [`SELECT /*! SQL_NO_CACHE */ id FROM users`, [], isMysql],
    [`SELECT id FROM posts /*!99999 WHERE 1 */, users`, [], isMysql],
  ];
  it.each(cases.filter(([, , here]) => here))('is refused: %s', async (sql, params) => {
    const { source, wire } = await start();
    await expect(source.query(sql, params)).rejects.toMatchObject(REFUSED);
    expect(wire).toEqual([]);
  });

  it.runIf(isMysql)('but an ordinary table can have a comment that is run', async () => {
    const { source } = await start();
    const sql = `SELECT /*! SQL_NO_CACHE */ id FROM comments WHERE users IS NULL OR users <> 'users'`;
    expect(await source.query(sql)).toEqual([{ id: 1 }]);
  });

  it('the hash column can still be selected directly', async () => {
    const { source } = await start();
    const [row] = await source.query(`SELECT ${hash} AS h FROM users WHERE id = 1`);
    expect(row.h).toMatch(/^tfe1[.][0-9a-f]{32}[.]$/);
  });
});
