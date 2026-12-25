/** The promises of the README, on a real database. */
import {
  Any,
  Column,
  DataSource,
  DeleteDateColumn,
  Entity,
  Equal,
  ILike,
  In,
  Index,
  IsNull,
  LessThan,
  Like,
  ManyToOne,
  MoreThan,
  Not,
  OneToMany,
  PrimaryGeneratedColumn,
  Raw,
  UpdateDateColumn,
  Between,
} from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEncryption, EncryptionConfigError, UnsupportedQueryError } from '../src/index';
import {
  closeAll,
  closeLater,
  isPostgres,
  open,
  type Wire,
  withoutStored,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const lower = (value: string): string => value.trim().toLowerCase();

class Profile {
  @enc.Column({ searchable: true, normalize: false, nullable: true })
  phone?: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  lang?: string | null;
}

@Entity('users')
class User {
  @PrimaryGeneratedColumn()
  id!: number;

  @enc.Column({ unique: true, normalize: lower })
  email!: string;

  @enc.Column({ nullable: true })
  note!: string | null;

  @enc.Column({ type: 'number', searchable: true, nullable: true })
  salary!: number | null;

  @enc.Column({ type: 'boolean', nullable: true })
  active!: boolean | null;

  @enc.Column({ type: 'date', searchable: true, nullable: true })
  born!: Date | null;

  @enc.Column({ type: 'json', nullable: true })
  settings!: { theme: string; tags: string[] } | null;

  @Column({ type: 'varchar', length: 50, default: 'Dhaka' })
  city!: string;

  @Column(() => Profile)
  profile!: Profile;

  @OneToMany(() => Post, (post) => post.user)
  posts!: Post[];

  @DeleteDateColumn()
  gone!: Date | null;

  @UpdateDateColumn()
  changed!: Date;
}

@Entity('posts')
@Index(['userId', 'titleHash'], { unique: true })
class Post {
  @PrimaryGeneratedColumn()
  id!: number;

  @enc.Column({ searchable: true, normalize: false })
  title!: string;

  @Column({ type: 'int', nullable: true })
  userId!: number | null;

  @ManyToOne(() => User, (user) => user.posts)
  user!: User;
}

let source: DataSource;
let wire: Wire;
beforeAll(async () => {
  ({ source, wire } = await open([User, Post], enc.protect));
});
afterAll(closeAll);

const users = () => source.getRepository(User);
const posts = () => source.getRepository(Post);
const readable = /ada|bob@|SECRET|4242|theme|1815/i;
/** No statement so far had a readable value in it. */
const expectNoLeak = (): void => {
  for (const { sql, params } of wire) {
    expect(sql).not.toMatch(readable);
    // base64url can contain "ada" by chance: look at everything but our own values
    const other = params.filter((value) => !String(value).startsWith('tfe1.'));
    expect(JSON.stringify(other)).not.toMatch(readable);
  }
};

beforeEach(async () => {
  await posts().createQueryBuilder().delete().execute();
  await users().createQueryBuilder().delete().execute();
  await users().save([
    {
      email: 'Ada@x.io',
      note: 'SECRET note',
      salary: 4242,
      active: true,
      born: new Date('1815-12-10T00:00:00Z'),
      settings: { theme: 'dark', tags: ['a'] },
      profile: { phone: '0171', lang: 'en' },
    },
    { email: 'bob@x.io', note: null, salary: 10, city: 'Sylhet', profile: { phone: null } },
  ]);
  await posts().save({
    title: 'SECRET title',
    userId: (await users().findOneByOrFail({ city: 'Dhaka' })).id,
  });
});
const emails = (found: User[]): string[] => found.map(({ email }) => email).sort();

describe('reading and writing', () => {
  it('gives back what was saved, with its type, and stores no readable value', async () => {
    const ada = await users().findOneByOrFail({ email: 'ada@x.io' });
    expect(ada).toMatchObject({
      email: 'Ada@x.io',
      note: 'SECRET note',
      salary: 4242,
      active: true,
      settings: { theme: 'dark', tags: ['a'] },
      profile: { phone: '0171', lang: 'en' },
      city: 'Dhaka',
    });
    expect(ada.born).toEqual(new Date('1815-12-10T00:00:00Z'));
    expect(Object.keys(ada)).not.toContain('emailHash');
    const rows = await source.query('SELECT * FROM users');
    expect(withoutStored(rows)).not.toMatch(/ada@|SECRET|4242|dark/i);
    expect(rows[0].email).toMatch(/^tfe1\.[0-9a-f]{32}\.[0-9a-f]{8}\.k1\./);
    expect(rows[0].emailHash).toBe(rows[0].email.slice(0, 38));
    expectNoLeak();
  });

  it('writes only what changed', async () => {
    const ada = await users().findOneByOrFail({ email: 'ada@x.io' });
    wire.length = 0;
    await users().save(ada);
    expect(wire.filter(({ sql }) => /^update/i.test(sql))).toEqual([]);
    ada.note = 'SECRET 2';
    await users().save(ada);
    const [update] = wire.filter(({ sql }) => /^update/i.test(sql));
    expect(update.sql).toMatch(/note/);
    expect(update.sql).not.toMatch(/email|salary/);
    expect((await users().findOneByOrFail({ id: ada.id })).note).toBe('SECRET 2');
    expectNoLeak();
  });

  it('updates and deletes by an encrypted value', async () => {
    await users().update({ email: 'ADA@x.io' }, { note: 'SECRET 3', salary: null });
    expect(await users().findOneBy({ email: 'ada@x.io' })).toMatchObject({
      note: 'SECRET 3',
      salary: null,
    });
    expect((await users().delete({ email: In(['bob@x.io', 'nobody']) })).affected).toBe(1);
    await users().softDelete({ email: 'ada@x.io' });
    expect(await users().count()).toBe(0);
    expect(await users().count({ withDeleted: true })).toBe(1);
    expectNoLeak();
  });

  it('encrypts equal values differently', async () => {
    await users().insert([
      { email: 'a@x.io', note: 'same' },
      { email: 'b@x.io', note: 'same' },
    ]);
    const rows = await source.query('SELECT note FROM users WHERE note IS NOT NULL AND id > 0');
    expect(new Set(rows.map((row: any) => row.note)).size).toBe(rows.length);
  });
});

describe('searching', () => {
  it('finds by exact value', async () => {
    const find = async (where: any) => emails(await users().find({ where }));
    expect(await find({ email: ' ADA@X.io ' })).toEqual(['Ada@x.io']);
    expect(await find({ email: Equal('ada@x.io') })).toEqual(['Ada@x.io']);
    expect(await find({ email: Not('ada@x.io') })).toEqual(['bob@x.io']);
    expect(await find({ email: In(['ada@x.io', 'bob@x.io', 'x']) })).toEqual([
      'Ada@x.io',
      'bob@x.io',
    ]);
    expect(await find({ email: Not(In(['ada@x.io'])) })).toEqual(['bob@x.io']);
    expect(await find({ email: In([]) })).toEqual([]);
    expect(await find([{ email: 'ada@x.io' }, { salary: 10 }])).toEqual(['Ada@x.io', 'bob@x.io']);
    expect(await find({ salary: 4242, city: 'Dhaka' })).toEqual(['Ada@x.io']);
    expect(await find({ born: new Date('1815-12-10T00:00:00Z') })).toEqual(['Ada@x.io']);
    expect(await find({ profile: { phone: '0171' } })).toEqual(['Ada@x.io']);
    expect(await find({ note: IsNull() })).toEqual(['bob@x.io']);
    expect(await find({ note: Not(IsNull()) })).toEqual(['Ada@x.io']);
    expect(await find({ posts: { title: 'SECRET title' } })).toEqual(['Ada@x.io']);
    if (isPostgres) {
      expect(await find({ email: Any(['ada@x.io', 'x']) })).toEqual(['Ada@x.io']);
    }
    expectNoLeak();
  });

  it('works with relations, pages, counts and query builders', async () => {
    const [found, count] = await users().findAndCount({
      where: { email: In(['ada@x.io', 'bob@x.io']) },
      relations: { posts: true },
      order: { id: 'ASC' },
      take: 1,
    });
    expect(count).toBe(2);
    expect(found[0].posts[0].title).toBe('SECRET title');
    expect(await users().existsBy({ email: 'ada@x.io' })).toBe(true);
    const built = await users()
      .createQueryBuilder('u')
      .leftJoinAndSelect('u.posts', 'p')
      .where('u.email = :email AND p.title IN (:...titles)', {
        email: 'ada@x.io',
        titles: ['SECRET title'],
      })
      .getOne();
    expect(built?.posts[0].title).toBe('SECRET title');
    expectNoLeak();
  });

  it.each([
    ['Like', { email: Like('%ada%') }],
    ['ILike', { email: ILike('ada%') }],
    ['MoreThan', { salary: MoreThan(5) }],
    ['Not(LessThan)', { salary: Not(LessThan(5)) }],
    ['Between', { born: Between(new Date(1), new Date(2)) }],
    ['a column that is not searchable', { note: 'SECRET note' }],
    ['Raw with a function', { email: Raw((name) => `lower(${name}) = 'x'`) }],
  ])('refuses %s', async (_, where: any) => {
    wire.length = 0;
    await expect(users().findBy(where)).rejects.toThrow(UnsupportedQueryError);
    await expect(users().delete(where)).rejects.toThrow(UnsupportedQueryError);
    expect(wire).toEqual([]);
  });

  it('refuses sorting, grouping and distinct', async () => {
    await expect(users().find({ order: { email: 'ASC' } })).rejects.toThrow(/cannot sort/);
    const qb = () => users().createQueryBuilder('u');
    await expect(qb().select('u.email').groupBy('u.email').getRawMany()).rejects.toThrow(/group/);
    await expect(qb().select('u.email').distinct().getRawMany()).rejects.toThrow(/DISTINCT/);
    await expect(users().increment({ id: 1 }, 'salary', 1)).rejects.toThrow(UnsupportedQueryError);
  });
});

describe('unique values', () => {
  it('refuses a duplicate, also in other letters', async () => {
    await expect(users().save({ email: 'ADA@x.io' })).rejects.toThrow(/unique|duplicate/i);
    await expect(users().update({ email: 'bob@x.io' }, { email: 'ada@X.io' })).rejects.toThrow(
      /unique|duplicate/i,
    );
    expect(await users().count()).toBe(2);
  });

  it('works together with another column', async () => {
    const { id } = await users().findOneByOrFail({ email: 'ada@x.io' });
    await expect(posts().insert({ title: 'SECRET title', userId: id })).rejects.toThrow(
      /unique|duplicate/i,
    );
    await posts().insert({ title: 'SECRET title', userId: null });
  });

  it('upserts by an encrypted value', async () => {
    await users().upsert({ email: 'ADA@x.io', note: 'SECRET 4' }, ['email']);
    await users().upsert({ email: 'new@x.io', note: 'n' }, ['email']);
    expect(await users().count()).toBe(3);
    expect(await users().findOneBy({ email: 'ada@x.io' })).toMatchObject({
      email: 'ADA@x.io',
      note: 'SECRET 4',
      salary: 4242,
    });
    expectNoLeak();
  });
});

describe('the tables', () => {
  it('are stable: nothing to change after synchronize', async () => {
    const { upQueries } = await source.driver.createSchemaBuilder().log();
    expect(upQueries.map(({ query }) => query)).toEqual([]);
    await source.synchronize();
    expect(await users().findOneBy({ email: 'ada@x.io' })).not.toBeNull();
  });
});

describe('without protect()', () => {
  it('nothing can be written or read', async () => {
    const { source: bare } = await open([User, Post], (s) => s, { synchronize: false });
    closeLater(bare);
    const repository = bare.getRepository(User);
    await expect(repository.save({ email: 'ada@x.io' })).rejects.toThrow(EncryptionConfigError);
    await expect(repository.findBy({ email: 'ada@x.io' })).rejects.toThrow(EncryptionConfigError);
  });
});
