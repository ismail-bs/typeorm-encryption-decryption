/**
 * Tables called "order", "user" or "select", next to ordinary tables with
 * columns of these names. Nothing on the ordinary table may be refused, and
 * the encrypted one must work as always.
 */
import 'reflect-metadata';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  ViewColumn,
  ViewEntity,
} from 'typeorm';
import { createEncryption } from '../src/index';
import { closeAll, db, isMysql, isPostgres, isSqlite, open } from './support/connect';

const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
const searchable = { searchable: true, normalize: false } as const;
afterAll(closeAll);

const NAMES =
  'order group set count table type name select from user account status comment key value where into update index view date data role session first last public values'.split(
    ' ',
  );

describe('a table with encrypted columns that is called', () => {
  it.each(NAMES)('%s', async (name) => {
    @Entity(name)
    class Secret {
      @PrimaryGeneratedColumn() id!: number;
      @enc.Column({ unique: true, normalize: false }) email!: string;
      @Column({ type: 'int', default: 0 }) visits!: number;
    }
    @Entity('things')
    class Thing {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ name, type: 'varchar', length: 50, unique: true }) own!: string;
      @Column({ type: 'int', default: 0 }) amount!: number;
    }
    @Entity('notes')
    class Note {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @ManyToOne(() => Secret, { onDelete: 'CASCADE' })
      @JoinColumn({ name })
      owner!: Secret;
    }
    const { source } = await open([Secret, Thing, Note], enc.protect);
    // A second time: TypeORM reads the tables back and compares.
    await source.synchronize();

    const things = source.getRepository(Thing);
    await things.insert([
      { id: 1, own: 'a' },
      { id: 2, own: 'b' },
    ]);
    await things.update({ own: 'a' }, { own: 'c' });
    await things.increment({ own: 'c' }, 'amount', 2);
    await things.upsert({ id: 2, own: 'b', amount: 5 }, ['own']);
    await things.save({ id: 3, own: 'd' });
    expect(await things.find({ order: { own: 'DESC' }, take: 2 })).toEqual([
      { id: 3, own: 'd', amount: 0 },
      { id: 1, own: 'c', amount: 2 },
    ]);
    const groups = things.createQueryBuilder('t').select('t.own', 'own').addSelect('COUNT(*)', 'n');
    expect(await groups.groupBy('t.own').having('COUNT(*) > 0').getRawMany()).toHaveLength(3);
    await things.delete({ own: 'c' });
    expect(await things.count()).toBe(2);

    const secrets = source.getRepository(Secret);
    const ada = await secrets.save({ email: 'ada', visits: 1 });
    await secrets.save({ email: 'bob', visits: 2 });
    await secrets.upsert({ email: 'ada', visits: 3 }, ['email']);
    await secrets.update({ email: 'bob' }, { email: 'carl' });
    const found = await secrets.find({ where: { email: 'ada' }, order: { visits: 'ASC' } });
    expect(found).toEqual([{ id: ada.id, email: 'ada', visits: 3 }]);
    await expect(secrets.insert({ email: 'ada' })).rejects.toThrow(/unique|duplicate/i);

    const notes = source.getRepository(Note);
    await notes.save({ id: 1, owner: ada });
    const where = { owner: { email: 'ada' } };
    expect(await notes.find({ where, relations: { owner: true } })).toEqual([
      { id: 1, owner: found[0] },
    ]);
    await notes.delete({ owner: { id: ada.id } });
    expect(await notes.count()).toBe(0);
    await secrets.delete({ email: 'carl' });
    expect(await secrets.count()).toBe(1);
    const [stored] = await source.query(`SELECT * FROM ${isMysql ? `\`${name}\`` : `"${name}"`}`);
    expect(stored.email).toMatch(/^tfe1[.]/);
  });
});

describe('names that only look like an encrypted one', () => {
  it('in a view, a CHECK and an index', async () => {
    @Entity('user')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...searchable }) age!: string;
      @enc.Column() no!: string;
      @Column({ type: 'int' }) stage!: number;
    }
    Check('stage > 0')(User);
    if (!isMysql) Index(['stage'], { where: 'stage IS NOT NULL' })(User);
    @Entity('logs')
    class Log {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'int' }) userId!: number;
    }
    @ViewEntity({
      name: 'log_users',
      expression: (source) =>
        source.createQueryBuilder().select('l.userId', 'userId').from(Log, 'l'),
    })
    class LogUser {
      @ViewColumn() userId!: number;
    }
    const { source } = await open([User, Log, LogUser], enc.protect);
    await source.getRepository(Log).insert({ id: 1, userId: 7 });
    expect(await source.getRepository(LogUser).find()).toEqual([{ userId: 7 }]);
    const logs = source.getRepository(Log).createQueryBuilder('l');
    expect(await logs.comment('why?').getCount()).toBe(1);
  });

  it('but the encrypted name itself is refused there', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() age!: string;
    }
    @ViewEntity({ name: 'ages', expression: 'SELECT p.age AS age FROM people p' })
    class Age {
      @ViewColumn() age!: string;
    }
    await expect(open([Person, Age], enc.protect)).rejects.toThrow(/view "ages"/);
    @Entity('checked')
    class Checked {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() age!: string;
    }
    Check("AGE <> ''")(Checked);
    await expect(open([Checked], enc.protect)).rejects.toThrow(/CHECK/);
  });
});

describe.runIf(!isSqlite)('one table name in two schemas', () => {
  it.each(['encrypted', 'ordinary'])('the other one is %s', async (kind) => {
    const other = `tfe_test_other_${process.pid}_${kind}`;
    const place = isPostgres ? { schema: other } : { database: other };
    @Entity('acc')
    class Main {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ ...searchable }) email!: string;
    }
    @Entity({ name: 'acc', ...place })
    class Other {
      @PrimaryColumn({ type: 'int' }) id!: number;
      email!: string;
    }
    if (kind === 'encrypted') enc.Column({ ...searchable, type: 'text' })(Other.prototype, 'email');
    else Column({ type: 'varchar', length: 50 })(Other.prototype, 'email');
    const { source } = await open([Main, Other], enc.protect, { synchronize: false });
    await source.query(`CREATE ${isPostgres ? 'SCHEMA' : 'DATABASE'} ${other}`);
    try {
      await source.synchronize();
      await source.synchronize();
      for (const Table of [Main, Other]) {
        const table = source.getRepository<Main>(Table);
        await table.insert({ id: 1, email: 'a' });
        await table.update({ email: 'a' }, { email: 'b' });
        expect(await table.findBy({ email: 'b' })).toEqual([{ id: 1, email: 'b' }]);
      }
      const raw = async (name: string) =>
        (await source.query(`SELECT email FROM ${name}`))[0].email;
      expect(await raw('acc')).toMatch(/^tfe1[.]/);
      expect(await raw(`${other}.acc`)).toMatch(kind === 'encrypted' ? /^tfe1[.]/ : /^b$/);
    } finally {
      if (db !== 'postgres') await source.query(`DROP DATABASE ${other}`);
    }
  });
});
