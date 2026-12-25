/** One test for every problem that an independent review found. */
import 'reflect-metadata';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Column, Entity, In, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import { createEncryption, encryptionStatus, reencrypt } from '../src/index';
import { closeAll, db, isMysql, isPostgres, isSqlite, open } from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const S = { searchable: true, normalize: false } as const;
afterAll(closeAll);

@Entity('cities')
class City {
  @PrimaryColumn({ type: 'int' }) id!: number;
  @enc.Column({ ...S }) mayor!: string;
  @Column({ type: 'varchar', length: 50 }) name!: string;
}
class Address {
  @enc.Column({ ...S }) street!: string;
  @Column({ type: 'varchar', length: 50, nullable: true }) zip!: string | null;
}
@Entity('users')
class User {
  @PrimaryGeneratedColumn() id!: number;
  @enc.Column({ ...S }) email!: string;
  @enc.Column({ nullable: true }) note!: string | null;
  @Column({ type: 'varchar', length: 50, nullable: true }) name!: string | null;
  @Column(() => Address) address!: Address;
  @ManyToOne(() => City) city!: City;
}

describe('an entity that is not found', () => {
  it('is reported without the readable values', async () => {
    const { source } = await open([User, City], enc.protect);
    const users = source.getRepository(User);
    const text = (alias = 'u') =>
      users.createQueryBuilder(alias).where('u.email = :e', { e: 'ZZ' });
    const all: (() => Promise<unknown>)[] = [
      () => users.findOneByOrFail({ email: 'ZZ' }),
      () => users.findOneByOrFail([{ email: 'ZZ' }, { address: { street: 'ZZ' }, name: 'shown' }]),
      () => users.findOneOrFail({ where: { email: In(['ZZ']), city: { mayor: 'ZZ' } } }),
      () => text().getOneOrFail(),
      () => text().clone().getOneOrFail(),
      () => source.manager.findOneByOrFail(User, { email: 'ZZ' }),
      () => source.transaction((m) => m.findOneByOrFail(User, { email: 'ZZ' })),
      () => source.transaction((m) => m.getRepository(User).findOneByOrFail({ email: 'ZZ' })),
    ];
    for (const find of all) {
      const error: any = await find().catch((caught: unknown) => caught);
      expect(error.name).toBe('EntityNotFoundError');
      expect(inspect(error, { depth: 10 }) + error.stack + error.message).not.toContain('ZZ');
    }
    const error = await users.findOneByOrFail([{ name: 'shown' }]).catch((caught) => caught);
    expect(error.message).toContain('shown');
  });
});

describe('statements at the same time', () => {
  it('keep their order while the hash column is checked', async () => {
    @Entity('parents')
    class Parent {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S }) email!: string;
    }
    @Entity('children')
    class Child {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @ManyToOne(() => Parent) parent!: Parent;
    }
    const { source } = await open([Parent, Child], enc.protect);
    await source.transaction((m) =>
      Promise.all([
        m.insert(Parent, { id: 1, email: 'a' }),
        m.insert(Child, { id: 1, parent: { id: 1 } }),
        m.insert(Parent, { id: 2, email: 'b' }),
        m.insert(Child, { id: 2, parent: { id: 2 } }),
      ]),
    );
    expect(await source.getRepository(Child).count()).toBe(2);
  });
});

describe('the values of a finished statement', () => {
  it('cannot be exchanged for readable ones', async () => {
    const { source } = await open([User, City], enc.protect);
    const update = source.createQueryBuilder().update(User).set({ note: 'x' }).where('id = 1');
    const [sql, params] = update.getQueryAndParameters();
    await source.query(sql, params);
    params[0] = 'readable';
    await expect(source.query(sql, params)).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
  });

  it('one operator for two queries is an error that says why', async () => {
    const { source } = await open([User, City], enc.protect);
    const operator = In(['a']);
    await source.getRepository(User).findBy({ email: operator });
    await expect(source.getRepository(User).findBy({ name: operator })).rejects.toThrow(/new In/);
  });
});

describe.runIf(isSqlite)('SQLite', () => {
  it.each([
    [`INSERT INTO cities ('id', 'mayor', 'name') VALUES (1, ?, 'x')`],
    [`UPDATE cities SET 'mayor' = ?`],
    [`UPDATE cities SET name = 'x', 'mayor' = ?`],
    [`UPDATE cities SET ('mayor') = (?)`],
    [`UPDATE cities SET ('name', 'mayor') = ('x', ?)`],
  ])('refuses a text as the name of a column: %s', async (sql) => {
    const { source } = await open([User, City], enc.protect);
    await expect(source.query(sql, ['readable'])).rejects.toMatchObject({
      code: 'ERR_TFE_UNSUPPORTED',
    });
  });
});

describe('the hash column in a condition of your own', () => {
  it('only accepts a hash', async () => {
    const { source, wire } = await open([User, City], enc.protect);
    const users = source.getRepository(User);
    const name = isMysql ? '`emailHash`' : '"emailHash"';
    for (const where of [`${name} = :e`, `:e = ${name}`, `u.${name} IN (:e)`]) {
      const find = users.createQueryBuilder('u').where(where, { e: 'readable' }).getMany();
      await expect(find).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
    }
    expect(JSON.stringify(wire)).not.toContain('readable');
  });
});

describe('two entities for one table', () => {
  it.runIf(isPostgres)('must agree on what the values are bound to', async () => {
    @Entity('shared')
    class One {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() note!: string;
    }
    @Entity({ name: 'shared', schema: 'app' })
    class Two {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() note!: string;
    }
    const opening = open([One, Two], enc.protect, { schema: 'app', synchronize: false });
    await expect(opening).rejects.toThrow(/in the same way/);
  });

  it.runIf(isPostgres)('a name that PostgreSQL would cut is refused', async () => {
    @Entity('long')
    class Long {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S, name: 'x'.repeat(60) }) note!: string;
    }
    await expect(open([Long], enc.protect)).rejects.toThrow(/63 bytes/);
  });
});

describe('a column that becomes searchable', () => {
  it('warns when a value has no hash', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const plain = class {} as any;
    PrimaryColumn({ type: 'int' })(plain.prototype, 'id');
    enc.Column({ type: 'text' })(plain.prototype, 'email');
    Entity('later')(plain);
    const { source, options } = await open([plain], enc.protect);
    await source.getRepository(plain).insert({ id: 1, email: 'a' });
    const [{ email }] = await source.query('SELECT email FROM later');

    const now = class {} as any;
    PrimaryColumn({ type: 'int' })(now.prototype, 'id');
    enc.Column({ ...S, type: 'text' })(now.prototype, 'email');
    Entity('later')(now);
    let next = source;
    if (isSqlite) {
      next = (await open([now], enc.protect)).source;
      const runner = next.createQueryRunner();
      const { protectionOf } = await import('../src/protect');
      await protectionOf(next).raw(runner)('INSERT INTO later (id, email) VALUES (1, ?)', [email]);
    } else {
      const { DataSource } = await import('typeorm');
      const { closeLater } = await import('./support/connect');
      next = closeLater(enc.protect(new DataSource({ ...options, entities: [now] } as any)));
      await next.initialize();
    }
    const rows = next.getRepository(now);
    expect(await rows.findBy({ email: 'a' })).toEqual([]);
    expect(await rows.find()).toMatchObject([{ email: 'a' }]);
    await rows.find();
    const ours = warn.mock.calls.filter(([, info]: any) => info?.code === 'TFE_KEY005');
    expect(ours).toHaveLength(1);
    await reencrypt(next, now);
    expect(await rows.findBy({ email: 'a' })).toHaveLength(1);
    warn.mockRestore();
  });
});

describe.runIf(isMysql)('MySQL and MariaDB', () => {
  it('reencrypt() reaches every row with an ENUM in the primary key', async () => {
    @Entity('settings')
    class Setting {
      @PrimaryColumn({ type: 'int' }) userId!: number;
      @PrimaryColumn({ type: 'enum', enum: ['sms', 'email', 'push'] }) channel!: string;
      @enc.Column() address!: string;
    }
    const { source } = await open([Setting], enc.protect);
    const rows = [1, 2, 3].flatMap((userId) =>
      ['sms', 'email', 'push'].map((channel) => ({ userId, channel, address: 'x' })),
    );
    await source.getRepository(Setting).insert(rows);
    for (const batchSize of [1, 2, 3, 4, 100]) {
      const seen = await reencrypt(source, Setting, { batchSize });
      expect(seen).toMatchObject({ scanned: 9, done: true });
    }
    expect((await encryptionStatus(source, Setting)).address.values).toBe(9);
    // In two parts, from where the first one stopped
    const stop = new AbortController();
    const first = await reencrypt(source, Setting, {
      batchSize: 4,
      signal: stop.signal,
      onProgress: () => stop.abort(),
    });
    const second = await reencrypt(source, Setting, { batchSize: 4, after: first.cursor });
    expect(first.scanned + second.scanned).toBe(9);
  });

  it('accepts the hint of maxExecutionTime() and refuses others', async () => {
    const { source } = await open([User, City], enc.protect);
    const query = () => source.getRepository(User).createQueryBuilder('u').where({ email: 'a' });
    if (db === 'mysql') expect(await query().maxExecutionTime(1000).getMany()).toEqual([]);
    const hint = `SELECT /*+ SET_VAR(sql_mode='') */ id FROM users`;
    await expect(source.query(hint)).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
    await source.transaction(async (m) => {
      const locked = m.createQueryBuilder(User, 'u').where('u.email = :e', { e: 'a' });
      expect(await locked.setLock('pessimistic_read').getMany()).toEqual([]);
    });
  });

  it('refuses VALUES ROW()', async () => {
    const { source } = await open([User, City], enc.protect);
    const sql = 'INSERT INTO cities (id, mayor, name) VALUES ROW(1, ?, ?)';
    await expect(source.query(sql, ['readable', 'x'])).rejects.toMatchObject({
      code: 'ERR_TFE_UNSUPPORTED',
    });
  });

  it('a name with letters outside of ASCII, and a very big insert', async () => {
    @Entity('sizes')
    class Size {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...S, name: 'Größe' }) size!: string;
      @Column({ type: 'int' }) a!: number;
      @Column({ type: 'int' }) b!: number;
    }
    const { source } = await open([Size], enc.protect);
    const sizes = source.getRepository(Size);
    const rows = Array.from({ length: 33_000 }, (_, id) => ({ id, size: `s${id}`, a: 1, b: 2 }));
    await sizes.insert(rows);
    expect(await sizes.findBy({ size: 's32999' })).toEqual([rows[32_999]]);
  }, 60_000);
});

describe.runIf(isPostgres)('PostgreSQL', () => {
  it('a lock on some of the tables, and what upsert cannot do', async () => {
    const { source } = await open([User, City], enc.protect);
    const users = source.getRepository(User);
    await source.transaction(async (m) => {
      const query = m.getRepository(User).createQueryBuilder('u').innerJoin('u.city', 'c');
      query.where('u.email = :e', { e: 'a' }).setLock('for_no_key_update', undefined, ['u', 'c']);
      expect(await query.getMany()).toEqual([]);
    });
    const skip = users.upsert({ id: 1, email: 'a', address: { street: 's' } } as any, {
      conflictPaths: ['id'],
      skipUpdateIfNoValuesChanged: true,
    });
    await expect(skip).rejects.toMatchObject({ code: 'ERR_TFE_UNSUPPORTED' });
  });
});
