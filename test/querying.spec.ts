/**
 * Every row of the tables in docs/QUERYING.md: the same query on ordinary and
 * on encrypted columns gives the same result, or the encrypted one is refused.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  And,
  Between,
  Brackets,
  Column,
  DeleteDateColumn,
  Entity,
  Equal,
  ILike,
  In,
  IsNull,
  LessThan,
  Like,
  ManyToOne,
  MoreThan,
  Not,
  OneToMany,
  Or,
  PrimaryColumn,
  Raw,
  type DataSource,
  type EntityTarget,
  type Repository,
} from 'typeorm';
import { createEncryption } from '../src/index';
import { closeAll, isPostgres, open, type Wire } from './support/connect';

const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
type Secret = (options: any) => PropertyDecorator;
const encrypted: Secret = ({ length: _, ...options }) => enc.Column(options);
const plain: Secret = ({ normalize: _, searchable: _s, type, ...options }) =>
  Column({ ...options, type: type === 'number' ? 'int' : 'varchar' });

const define = (secret: Secret) => {
  @Entity('users')
  class User {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @secret({ type: 'text', unique: true, normalize: false, length: 200 }) email!: string;
    @secret({ type: 'number', searchable: true, nullable: true }) age!: number | null;
    @secret({ type: 'text', nullable: true, length: 200 }) ssn!: string | null;
    @Column({ type: 'varchar', length: 50 }) city!: string;
    @DeleteDateColumn() gone!: Date | null;
    @OneToMany(() => Post, 'user', { cascade: true }) posts!: Post[];
  }
  @Entity('posts')
  class Post {
    @PrimaryColumn({ type: 'int' }) id!: number;
    @secret({ type: 'text', searchable: true, normalize: false, length: 200 }) title!: string;
    @Column({ type: 'int' }) stars!: number;
    @ManyToOne(() => User, 'posts') user!: User;
  }
  return { User: User as EntityTarget<any>, Post: Post as EntityTarget<any> };
};
interface Side {
  source: DataSource;
  users: Repository<any>;
  posts: Repository<any>;
  wire: Wire;
}
const sides: Side[] = [];
beforeAll(async () => {
  for (const [secret, wrap] of [
    [plain, (s: DataSource) => s] as const,
    [encrypted, enc.protect] as const,
  ]) {
    const { User, Post } = define(secret);
    const { source, wire } = await open([User, Post], wrap, {}, true);
    const users = source.getRepository(User);
    const posts = source.getRepository(Post);
    sides.push({ source, users, posts, wire });
  }
});
afterAll(closeAll);

const fill = async ({ users, posts }: Side): Promise<void> => {
  await posts.createQueryBuilder().delete().execute();
  await users.createQueryBuilder().delete().execute();
  await users.save([
    {
      id: 1,
      email: 'ZZada',
      age: 36,
      ssn: 'ZZ1',
      city: 'London',
      posts: [
        { id: 1, title: 'ZZt1', stars: 3 },
        { id: 2, title: 'ZZt2', stars: 5 },
      ],
    },
    {
      id: 2,
      email: 'ZZbob',
      age: 20,
      ssn: null,
      city: 'Dhaka',
      posts: [{ id: 3, title: 'ZZt1', stars: 1 }],
    },
    { id: 3, email: 'ZZcarl', age: null, ssn: 'ZZ1', city: 'Dhaka', posts: [] },
  ]);
};
const qb = ({ users }: Side) => users.createQueryBuilder('u').orderBy('u.id');
const order = { id: 'ASC' } as const;

const works: [string, (side: Side) => Promise<unknown>][] = [
  [
    'all, one, some columns',
    async ({ users }) => [
      await users.find({ order }),
      await users.findOneBy({ id: 2 }),
      await users.find({ select: { id: true, ssn: true }, order }),
    ],
  ],
  [
    'IsNull, Not(IsNull())',
    async ({ users }) => [
      await users.find({ where: { ssn: IsNull() }, order }),
      await users.find({ where: { ssn: Not(IsNull()) }, order }),
    ],
  ],
  [
    'COUNT(u.ssn)',
    (s) =>
      s.users
        .createQueryBuilder('u')
        .select('COUNT(u.ssn)', 'n')
        .getRawOne()
        .then(({ n: count }) => Number(count)),
  ],
  [
    'relations, both strategies',
    async ({ users }) => [
      await users.find({ relations: { posts: true }, order: { id: 'ASC', posts: { id: 'ASC' } } }),
      await users.find({
        relations: { posts: true },
        relationLoadStrategy: 'query',
        order: { id: 'ASC', posts: { id: 'ASC' } },
      }),
    ],
  ],
  [
    'pages with a join',
    ({ users }) =>
      users.findAndCount({
        relations: { posts: true },
        order: { id: 'ASC', posts: { id: 'ASC' } },
        skip: 1,
        take: 1,
      }),
  ],
  [
    'group and sort by other columns',
    (s) =>
      s.users
        .createQueryBuilder('u')
        .select('u.city', 'city')
        .addSelect('MAX(u.id)', 'last')
        .groupBy('u.city')
        .orderBy('u.city')
        .getRawMany(),
  ],
  [
    'update, set to null',
    async (s) => {
      await s.users.update({ id: 1 }, { ssn: null, email: 'ZZnew' });
      return qb(s).getMany();
    },
  ],
  [
    'save a loaded entity',
    async (s) => {
      const user = await s.users.findOneByOrFail({ id: 1 });
      user.ssn = 'ZZ9';
      await s.users.save(user);
      return qb(s).getMany();
    },
  ],
  [
    'insert, update, delete builders',
    async (s) => {
      await s.users
        .createQueryBuilder()
        .insert()
        .values({ id: 9, email: 'ZZ9', city: 'x' })
        .execute();
      await s.users
        .createQueryBuilder()
        .update()
        .set({ ssn: 'ZZu' })
        .where('id = :id', { id: 9 })
        .execute();
      await s.posts.createQueryBuilder().delete().where({ title: 'ZZt1' }).execute();
      return [await qb(s).getMany(), await s.posts.find({ order })];
    },
  ],
  [
    'transactions',
    async (s) => {
      await s.source
        .transaction(async (m) => {
          await m.withRepository(s.users).update({ email: 'ZZbob' }, { ssn: 'ZZt' });
        })
        .catch((e) => e);
      await s.source
        .transaction(async (m) => {
          await m.withRepository(s.users).delete({ email: 'ZZcarl' });
          throw new Error('back');
        })
        .catch(() => {});
      return qb(s).getMany();
    },
  ],
  [
    'value, Equal, Not, In, Not(In), In([])',
    ({ users }) =>
      Promise.all(
        [
          'ZZada',
          Equal('ZZada'),
          Not('ZZada'),
          In(['ZZada', 'ZZbob']),
          Not(In(['ZZada'])),
          In([]),
        ].map((email: any) => users.find({ where: { email }, order })),
      ),
  ],
  [
    'Or, And, numbers',
    async ({ users }) => [
      await users.find({ where: { email: Or(Equal('ZZada'), Equal('ZZbob')) }, order }),
      await users.find({ where: { email: And(Not('ZZada'), Not('ZZbob')) }, order }),
      await users.find({ where: { age: Or(Equal(36), IsNull()) }, order }),
      await users.find({ where: { age: Not(20) }, order }),
    ],
  ],
  [
    'Raw with a parameter',
    ({ users }) => users.find({ where: { email: Raw((name) => `${name} = :e`, { e: 'ZZbob' }) } }),
  ],
  [
    'lists of conditions, relations',
    async ({ users }) => [
      await users.find({ where: [{ email: 'ZZada' }, { age: 20 }], order }),
      await users.find({ where: { posts: { title: 'ZZt1' } }, order }),
    ],
  ],
  [
    'count, exists, sum of another column',
    async ({ users, posts }) => [
      await users.countBy({ email: 'ZZada' }),
      await users.existsBy({ age: 20 }),
      await users.exists({ where: { email: 'x' } }),
      Number(await posts.sum('stars', { title: 'ZZt1' })),
    ],
  ],
  [
    'builder: text conditions',
    (s) =>
      qb(s)
        .where('u.email = :e OR u.email IN (:...list)', { e: 'ZZada', list: ['ZZbob', 'x'] })
        .andWhere('u.email <> :no', { no: 'ZZcarl' })
        .getMany(),
  ],
  [
    'builder: Brackets, join conditions',
    (s) =>
      qb(s)
        .leftJoinAndSelect('u.posts', 'p', 'p.title = :t', { t: 'ZZt2' })
        .where(new Brackets((q) => q.where('u.email = :a').orWhere('u.email = :b')), {
          a: 'ZZada',
          b: 'ZZbob',
        })
        .getMany(),
  ],
  [
    'builder: subqueries of ids',
    (s) =>
      qb(s)
        .where(
          (q) =>
            `u.id IN ${q.subQuery().select('p.userId').from(s.posts.target, 'p').where('p.title = :t').getQuery()}`,
        )
        .andWhere(
          (q) =>
            `EXISTS ${q.subQuery().select('1').from(s.posts.target, 'x').where('x.userId = u.id').getQuery()}`,
        )
        .setParameter('t', 'ZZt1')
        .getMany(),
  ],
  [
    'update and delete by value',
    async (s) => [
      (await s.users.update({ email: In(['ZZbob', 'ZZcarl']) }, { city: 'new' })).affected,
      (await s.users.delete({ email: 'ZZcarl' })).affected,
      await qb(s).getMany(),
    ],
  ],
  [
    'soft delete and restore',
    async (s) => {
      await s.users.softDelete({ email: 'ZZbob' });
      const during = await qb(s).select('u.id').getMany();
      await s.users.restore({ email: 'ZZbob' });
      return [during, await qb(s).getMany()];
    },
  ],
  [
    'upsert',
    async (s) => {
      await s.users.upsert(
        [
          { id: 1, email: 'ZZada', city: 'up' },
          { id: 8, email: 'ZZnew', age: 1, city: 'in' },
        ],
        ['email'],
      );
      return qb(s).getMany();
    },
  ],
  [
    'insert ... orUpdate',
    async (s) => {
      await s.users
        .createQueryBuilder()
        .insert()
        .values({ id: 1, email: 'ZZada', ssn: 'ZZo', city: 'o' })
        .orUpdate(['ssn', 'city'], ['email'])
        .execute();
      return qb(s).getMany();
    },
  ],
  [
    'query() with parameters',
    ({ source }) =>
      source.query(`SELECT id FROM users WHERE email = ${isPostgres ? '$1' : '?'}`, ['ZZbob']),
  ],
];

const ids = '(SELECT x.email FROM users x)';
const refused: [string, (side: Side) => Promise<unknown>][] = [
  ['Like', ({ users }) => users.findBy({ email: Like('ZZ%') })],
  ['ILike', ({ users }) => users.findBy({ email: ILike('ZZ%') })],
  ['MoreThan', ({ users }) => users.findBy({ age: MoreThan(1) })],
  ['LessThan', ({ users }) => users.findBy({ age: LessThan(1) })],
  ['Between', ({ users }) => users.findBy({ age: Between(1, 2) })],
  ['order', ({ users }) => users.find({ order: { email: 'ASC' } })],
  ['minimum()', ({ users }) => users.minimum('age')],
  ['sum()', ({ users }) => users.sum('age')],
  ['increment()', ({ users }) => users.increment({ id: 1 }, 'age', 1)],
  [
    'groupBy',
    (s) => s.users.createQueryBuilder('u').select('u.email').groupBy('u.email').getRawMany(),
  ],
  ['distinct', (s) => s.users.createQueryBuilder('u').select('u.email').distinct().getRawMany()],
  ['a function', (s) => qb(s).where('LOWER(u.email) = :e', { e: 'ZZada' }).getMany()],
  ['another column', (s) => qb(s).innerJoin('u.posts', 'p').where('u.email = p.title').getMany()],
  ['a column that is not searchable', ({ users }) => users.findBy({ ssn: 'ZZ1' })],
  [
    'an optional filter',
    (s) => qb(s).where('(:e IS NULL OR u.email = :e)', { e: 'ZZada' }).getMany(),
  ],
  ['a value in the SQL', (s) => qb(s).where("u.email = 'ZZada'").getMany()],
  ['IN with a subquery of values', (s) => qb(s).where(`u.email IN ${ids}`).getMany()],
  [
    'a calculated new value',
    (s) =>
      s.users
        .createQueryBuilder()
        .update()
        .set({ email: () => "'ZZx'" })
        .where('id = 1')
        .execute(),
  ],
  [
    'returning',
    (s) =>
      s.users
        .createQueryBuilder()
        .update()
        .set({ ssn: 'ZZr' })
        .where('id = 1')
        .returning(['ssn'])
        .execute(),
  ],
  ['UNION', ({ source }) => source.query('SELECT id FROM users UNION SELECT id FROM posts')],
  ['WITH', ({ source }) => source.query('WITH x AS (SELECT id FROM users) SELECT * FROM x')],
  [
    'INSERT ... SELECT',
    ({ source }) =>
      source.query(`INSERT INTO posts (id, title, stars) SELECT id, ssn, 1 FROM users`),
  ],
];

const noDates = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null, (key, inner) => (key === 'gone' ? undefined : inner)));

describe('works as with ordinary columns', () => {
  it.each(works)('%s', async (_, query) => {
    const results: unknown[] = [];
    for (const side of sides) {
      await fill(side);
      side.wire.length = 0;
      results.push(noDates(await query(side)));
    }
    expect(results[1]).toEqual(results[0]);
    for (const { params, sql } of sides[1].wire) {
      expect(sql).not.toContain('ZZ');
      for (const param of params)
        if (!String(param).startsWith('tfe1.')) expect(String(param)).not.toContain('ZZ');
    }
  });
});

describe('is refused before anything is sent', () => {
  it.each(refused)('%s', async (label, query) => {
    // TypeORM itself has no RETURNING on MySQL and SQLite.
    if (label === 'returning' && !isPostgres) return;
    const [, side] = sides;
    await fill(side);
    side.wire.length = 0;
    await expect(query(side)).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
    expect(side.wire.filter(({ sql }) => !/^(START|BEGIN|ROLLBACK)/.test(sql))).toEqual([]);
  });
});
