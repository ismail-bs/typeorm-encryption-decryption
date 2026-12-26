/** Changing keys and settings on a table with data. */
import {
  Column,
  DataSource,
  DeleteDateColumn,
  Entity,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  QueryFailedError,
  UpdateDateColumn,
  type DataSourceOptions,
} from 'typeorm';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createEncryption,
  encryptionStatus,
  reencrypt,
  type EncryptedColumnOptions,
  type EncryptionOptions,
} from '../src/index';
import {
  closeAll,
  closeLater,
  db,
  emptyDatabase,
  isMysql,
  isPostgres,
  isSqlite,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const keys = (...ids: number[]) => ids.map((n) => ({ id: `k${n}`, key: key(n) }));
afterAll(closeAll);

/** A table that stays while the settings change. SQLite: in a file, so that it stays too. */
async function table() {
  let options: DataSourceOptions = await emptyDatabase();
  let saved: Uint8Array | undefined;
  if (db === 'better-sqlite3') {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    options = { ...options, database: `${mkdtempSync(`${tmpdir()}/tfe-`)}/test.db` } as any;
  }
  let isNew = true;
  let last: DataSource | undefined;
  return async (settings: EncryptionOptions, email: EncryptedColumnOptions = {}) => {
    if (last && db === 'sqljs') saved = (last as any).sqljsManager.exportDatabase();
    await last?.destroy();
    const enc = createEncryption(settings);
    @Entity('users')
    class User {
      @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
      @enc.Column({ unique: true, normalize: false, ...email }) email!: string;
      @enc.Column({ type: 'json', nullable: true }) note!: unknown;
      @UpdateDateColumn() changed!: Date;
      @DeleteDateColumn() deleted!: Date | null;
    }
    const source = enc.protect(
      new DataSource({
        ...options,
        ...(saved ? { database: saved } : {}),
        entities: [User],
        synchronize: isNew,
      } as DataSourceOptions),
    );
    isNew = false;
    last = closeLater(source);
    await source.initialize();
    return { source, User, users: source.getRepository(User) };
  };
}

const people = (count: number) =>
  Array.from({ length: count }, (_, i): any => ({
    email: `u${i}@x.io`,
    note: i % 3 ? { i } : null,
  }));

describe('reencrypt', () => {
  // README, "Change the search key": why the application must look for a value first.
  it('stops at a duplicate that only a search can see while there are two search keys', async () => {
    const connect = await table();
    const first = await connect({ keys: keys(1), searchKey: key(9) });
    await first.users.insert([{ email: 'a@x.io' }, { email: 'gone@x.io' }]);
    await first.users.softDelete({ email: 'gone@x.io' });
    await expect(first.users.insert({ email: 'a@x.io' })).rejects.toThrow(QueryFailedError);

    const second = await connect({ keys: keys(1), searchKey: [key(8), key(9)] });
    const isTaken = (email: string) => second.users.exists({ where: { email }, withDeleted: true });
    expect(await isTaken('a@x.io')).toBe(true);
    expect(await isTaken('gone@x.io')).toBe(true);
    expect(await isTaken('new@x.io')).toBe(false);
    await second.users.insert({ email: 'a@x.io' }); // the unique index does not notice it
    expect(await second.users.countBy({ email: 'a@x.io' })).toBe(2);
    const error: any = await reencrypt(second.source, second.User).catch((caught) => caught);
    expect(error).toBeInstanceOf(QueryFailedError);
    expect(error.primaryKey).toEqual(['1']); // the row that could not be written
  });

  it('moves everything to a new encryption key and a new search key', async () => {
    const connect = await table();
    const first = await connect({ keys: keys(1), searchKey: key(9) });
    await first.users.insert(people(25));
    const changed = (await first.users.findOneByOrFail({ id: 1 })).changed;

    const second = await connect({ keys: keys(2, 1), searchKey: [key(8), key(9)] });
    await second.users.insert({ email: 'new@x.io' });
    // Found with either search key, and duplicates are only refused within one.
    expect(await second.users.countBy({ email: 'u3@x.io' })).toBe(1);
    expect(await second.users.countBy({ email: 'new@x.io' })).toBe(1);
    await expect(second.users.upsert({ email: 'u3@x.io' }, ['email'])).rejects.toThrow(
      /two search keys/,
    );
    expect(await encryptionStatus(second.source, second.User)).toEqual({
      email: {
        values: 26,
        nulls: 0,
        keys: { k1: 25, k2: 1 },
        withoutHash: 0,
        otherSearchKey: 25,
        notEncrypted: 0,
      },
      note: {
        values: 16,
        nulls: 10,
        keys: { k1: 16 },
        withoutHash: 16,
        otherSearchKey: 0,
        notEncrypted: 0,
      },
    });
    expect(await reencrypt(second.source, second.User, { dryRun: true })).toMatchObject({
      scanned: 26,
      updated: 25,
    });
    const progress: number[] = [];
    const result = await reencrypt(second.source, second.User, {
      batchSize: 10,
      onProgress: ({ scanned }) => progress.push(scanned),
    });
    expect(result).toMatchObject({ scanned: 26, updated: 25, skipped: 0, done: true });
    expect(progress).toEqual([10, 20, 26]);
    expect(await reencrypt(second.source, second.User)).toMatchObject({ updated: 0 });

    const third = await connect({ keys: keys(2), searchKey: key(8) });
    expect(await third.users.count()).toBe(26);
    const one = await third.users.findOneByOrFail({ email: 'u4@x.io' });
    expect(one.note).toEqual({ i: 4 });
    expect((await third.users.findOneByOrFail({ id: 1 })).changed).toEqual(changed);
    expect((await encryptionStatus(third.source, third.User)).email).toMatchObject({
      keys: { k2: 26 },
      otherSearchKey: 0,
    });
  });

  it('follows a new "normalize", and names the row of a duplicate', async () => {
    const connect = await table();
    const first = await connect({ keys: keys(1), searchKey: key(9) });
    await first.users.insert([{ email: 'a@x.io' }, { email: 'B@x.io' }, { email: 'b@x.io' }]);
    const lower = { normalize: (value: string) => value.toLowerCase() };
    const second = await connect({ keys: keys(1), searchKey: key(9) }, lower);
    expect(await second.users.countBy({ email: 'A@X.io' })).toBe(1);
    const error: any = await reencrypt(second.source, second.User).catch((caught) => caught);
    expect(error.message).toMatch(/unique|duplicate/i);
    expect(error.primaryKey).toEqual(['2']);
    await second.users.delete({ id: 2 });
    expect(await reencrypt(second.source, second.User)).toMatchObject({ updated: 0, done: true });
  });

  it('stops at a value it cannot decrypt, continues, and can be aborted', async () => {
    const connect = await table();
    const first = await connect({ keys: keys(1), searchKey: key(9) });
    await first.users.insert(people(5));
    const wrong = await connect({ keys: keys(2), searchKey: key(9) });
    const error: any = await reencrypt(wrong.source, wrong.User).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'ERR_TFE_DECRYPT', primaryKey: ['1'] });

    const second = await connect({ keys: keys(2, 1), searchKey: key(9) });
    const stop = new AbortController();
    const part = await reencrypt(second.source, second.User, {
      batchSize: 2,
      signal: stop.signal,
      onProgress: () => stop.abort(),
    });
    expect(part).toEqual({ scanned: 2, updated: 2, skipped: 0, done: false, cursor: ['2'] });
    expect(await reencrypt(second.source, second.User, { after: part.cursor })).toMatchObject({
      scanned: 3,
      updated: 3,
    });
    expect(await reencrypt(second.source, second.User, { after: [3] })).toMatchObject({
      scanned: 2,
    });
    // In a transaction that is rolled back
    await expect(
      second.source.transaction(async (manager) => {
        await reencrypt(manager, second.User);
        await encryptionStatus(manager, second.User);
        throw new Error('back');
      }),
    ).rejects.toThrow('back');
  });

  it.skipIf(isSqlite)(
    'never overwrites what the application writes at the same moment',
    async () => {
      const connect = await table();
      const first = await connect({ keys: keys(1), searchKey: key(9) });
      await first.users.insert(people(3));
      const { source, User, users } = await connect({ keys: keys(2, 1), searchKey: key(9) });
      const runner: any = source.createQueryRunner();
      const prototype = Object.getPrototypeOf(runner);
      await runner.release();
      const { query } = prototype;
      let writes = 0;
      // Between reading and writing a row, somebody else changes it.
      prototype.query = async function (sql: string, ...rest: any[]) {
        if (/^UPDATE .*users.* SET .*WHERE .*id.* AND/s.test(sql) && writes < 1) {
          writes += 1;
          prototype.query = query;
          await users.update({ id: 1 }, { email: 'other@x.io' });
        }
        return query.call(this, sql, ...rest);
      };
      try {
        const result = await reencrypt(source, User);
        expect(result).toMatchObject({ scanned: 3, skipped: 0, done: true });
      } finally {
        prototype.query = query;
      }
      expect(writes).toBe(1);
      expect((await users.findOneByOrFail({ id: 1 })).email).toBe('other@x.io');
      expect((await encryptionStatus(source, User)).email.keys).toEqual({ k2: 3 });
    },
  );

  it('works with other primary keys', async () => {
    const enc = createEncryption({ keys: keys(1), searchKey: key(9) });
    @Entity('parts')
    class Part {
      @PrimaryColumn({ type: 'varchar', length: 20 }) a!: string;
      @PrimaryColumn({ type: 'bigint' }) b!: string;
      @enc.Column() value!: string;
    }
    @Entity('days')
    class Day {
      @PrimaryColumn({ type: isPostgres ? 'timestamptz' : 'datetime', precision: 6 } as any)
      at!: Date;
      @enc.Column() value!: string;
    }
    @Entity('numbers')
    class Decimal {
      @PrimaryColumn({ type: 'decimal', precision: 30, scale: 10 }) id!: string;
      @enc.Column() value!: string;
    }
    const make = (settings: EncryptionOptions['keys'], options: any, synchronize: boolean) => {
      // The same classes, other keys: the ring is part of the column.
      void settings;
      return enc.protect(
        new DataSource({ ...options, entities: [Part, Day, Decimal], synchronize }),
      );
    };
    const source = closeLater(make(keys(1), await emptyDatabase(), true));
    await source.initialize();
    const big = ['9007199254740992', '9007199254740993', '9007199254740994'];
    await source
      .getRepository(Part)
      .insert(
        ['x', 'X', 'é']
          .flatMap((a) => big.map((b) => ({ a, b, value: a + b })))
          .slice(0, isMysql ? 3 : 9),
      );
    await source.getRepository(Day).insert([
      { at: new Date('2026-01-01T00:00:00.001Z'), value: '1' },
      { at: new Date('2026-01-01T00:00:00.002Z'), value: '2' },
    ]);
    await source.getRepository(Decimal).insert([
      { id: '1.0000000001', value: '1' },
      { id: '1.0000000002', value: '2' },
    ]);
    for (const [entity, rows] of [
      [Part, isMysql ? 3 : 9],
      [Day, 2],
      [Decimal, 2],
    ] as const) {
      const result = await reencrypt(source, entity, { batchSize: 1, dryRun: true });
      expect(result, entity.name).toMatchObject({ scanned: rows, done: true });
    }
  });

  it('refuses wrong arguments', async () => {
    const connect = await table();
    const { source, User } = await connect({ keys: keys(1), searchKey: key(9) });
    for (const options of [
      { batchSize: 0 },
      { batchSize: 1.5 },
      { after: [] },
      { after: [{}] },
      { after: [NaN] },
    ]) {
      await expect(reencrypt(source, User, options)).rejects.toMatchObject({
        code: 'ERR_TFE_CONFIG',
      });
    }
    expect(await reencrypt(source, User)).toMatchObject({ scanned: 0, done: true });
    @Entity('plain')
    class Plain {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'int' }) n!: number;
    }
    const enc = createEncryption({ keys: keys(1) });
    const other = closeLater(new DataSource({ ...(await emptyDatabase()), entities: [Plain] }));
    await expect(reencrypt(other, Plain)).rejects.toThrow(/not protected/);
    await enc.protect(other).initialize();
    await expect(encryptionStatus(other, Plain)).rejects.toThrow(/no encrypted columns/);
  });
});
