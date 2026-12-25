/** Definitions that cannot work are refused when the data source starts. */
import {
  Check,
  Column,
  DataSource,
  Entity,
  EntitySchema,
  getMetadataArgsStorage,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
  VersionColumn,
  ViewEntity,
  ChildEntity,
  TableInheritance,
} from 'typeorm';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createEncryption,
  createKeyProvider,
  EncryptionConfigError,
  UnsupportedQueryError,
  type EncryptedColumnOptions,
} from '../src/index';
import {
  closeAll,
  closeLater,
  emptyDatabase,
  isMysql,
  isOld,
  isPostgres,
  open,
} from './support/connect';

const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const exact = { searchable: true, normalize: false } as const;
afterAll(closeAll);

/** The transformer that @enc.Column() makes, for definitions that the decorator does not allow. */
const specimen = (): any => {
  class Any {}
  enc.Column()(Any.prototype, 'x');
  return getMetadataArgsStorage().columns.find(({ target }) => target === Any)?.options.transformer;
};
const start = (entities: any[], extra = {}) => open(entities, enc.protect, extra);

describe('refused definitions', () => {
  it('a primary key', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @PrimaryColumn({ type: 'varchar' }) @enc.Column() code!: string;
    }
    await expect(start([A])).rejects.toThrow(/defined more than once/);
    const Key = new EntitySchema({ name: 'Key', columns: { id: { type: 'text', primary: true } } });
    Key.options.columns.id!.transformer = specimen();
    await expect(start([Key], { synchronize: false })).rejects.toThrow(/primary key/);
  });

  it('a relation that joins on it', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ unique: true, normalize: false }) code!: string;
    }
    @Entity()
    class B {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @ManyToOne(() => A) @JoinColumn({ referencedColumnName: 'code' }) a!: A;
    }
    await expect(start([A, B])).rejects.toThrow(/relation cannot use/);
  });

  it('a CHECK, an index, a unique rule and an index condition on it', async () => {
    @Entity()
    @Check(`code <> ''`)
    class WithCheck {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    await expect(start([WithCheck])).rejects.toThrow(/CHECK/);
    @Entity()
    class WithIndex {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Index() @enc.Column() code!: string;
    }
    await expect(start([WithIndex])).rejects.toThrow(/index or unique rule/);
    @Entity()
    @Unique(['id', 'code'])
    class WithUnique {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column(exact) code!: string;
    }
    await expect(start([WithUnique])).rejects.toThrow(/codeHash/);
    @Entity()
    @Index(['n'], { where: `code IS NOT NULL` })
    class WithWhere {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'int' }) n!: number;
      @enc.Column() code!: string;
    }
    await expect(start([WithWhere])).rejects.toThrow(/"where" of an index/);
  });

  it('a view and a generated column that read it', async () => {
    @Entity('people')
    class Person {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    @ViewEntity({ expression: 'SELECT id, code FROM people' })
    class PersonView {
      id!: number;
    }
    await expect(start([Person, PersonView], { synchronize: false })).rejects.toThrow(/view/i);
    @Entity()
    class Generated {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
      @Column({
        type: 'varchar',
        length: 9,
        asExpression: 'left(code, 9)',
        generatedType: 'STORED',
      })
      short!: string;
    }
    await expect(start([Generated])).rejects.toThrow(/calculated from/);
  });

  it('one table with the column encrypted in one entity only, or in two ways', async () => {
    @Entity('same')
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    @Entity('same')
    class B {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'varchar' }) code!: string;
    }
    @Entity('same')
    class C {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ type: 'number' }) code!: number;
    }
    await expect(start([A, B], { synchronize: false })).rejects.toThrow(/in one entity and not/);
    await expect(start([A, C], { synchronize: false })).rejects.toThrow(/different options/);
  });

  it('a property that has the name of the hash column', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column(exact) code!: string;
      @Column({ type: 'varchar' }) codeHash!: string;
    }
    await expect(start([A])).rejects.toThrow(/defined more than once/);
  });

  it('a class and its child that define the same column', async () => {
    abstract class Base {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column(exact) code!: string;
    }
    @Entity()
    class A extends Base {
      @Column({ type: 'varchar' }) declare code: string;
    }
    await expect(start([A])).rejects.toThrow(/defined more than once/);
    // TypeORM keeps the one of the base class: this would store readable values.
    abstract class PlainBase {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'varchar' }) code!: string;
    }
    @Entity()
    class B extends PlainBase {
      @enc.Column() declare code: string;
    }
    await expect(start([B])).rejects.toThrow(/defined more than once/);
    @Entity()
    class Twice {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @Column({ type: 'varchar' }) @enc.Column() code!: string;
    }
    await expect(start([Twice])).rejects.toThrow(/defined more than once/);
  });

  it('options that make no sense', () => {
    const define = (options: any) => () =>
      enc.Column(options as EncryptedColumnOptions)({}, 'value');
    expect(define({ default: 'x' })).toThrow(/default/);
    expect(define({ length: 5 })).toThrow(/Unknown option "length"/);
    expect(define({ type: 'varchar' })).toThrow(/one of text, number/);
    expect(define({ type: 'json', searchable: true })).toThrow(/json column cannot be/);
    expect(define({ normalize: (v: string) => v })).toThrow(/only has a meaning/);
    expect(define({ ...exact, normalize: 'lower' })).toThrow(/function or false/);
    expect(define({ context: '' })).toThrow(/context/);
    const noSearch = createEncryption({ keys: [{ id: 'k1', key: key(1) }] });
    expect(() => noSearch.Column({ searchable: true })({}, 'value')).toThrow(/searchKey/);
    expect(() => enc.Column()({}, Symbol('x'))).toThrow(/with a name/);
    for (const options of [
      {},
      { keys: [], keyProvider: {} },
      { keyProvider: {} },
      { keys: [{ id: 'k', key: key(1) }], other: 1 },
    ]) {
      expect(() => createEncryption(options as any)).toThrow(EncryptionConfigError);
    }
    const keyProvider = createKeyProvider({ load: () => ({ keys: [{ id: 'k', key: key(1) }] }) });
    expect(() => createEncryption({ keyProvider, searchKey: key(2) })).toThrow(/from its load/);
  });

  it('what protect() cannot use', async () => {
    expect(() => enc.protect({} as DataSource)).toThrow(/TypeORM DataSource/);
    const source = new DataSource(await emptyDatabase());
    closeLater(source);
    await source.initialize();
    expect(() => enc.protect(source)).toThrow(/before initialize/);
    const other = { options: { type: 'mssql' }, driver: {}, buildMetadatas: () => {} };
    expect(() => enc.protect(other as any)).toThrow(/"mssql" is not supported/);
  });

  it.runIf(isMysql)('a searchable text without a choice for upper and lower case', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ searchable: true }) code!: string;
    }
    await expect(start([A])).rejects.toThrow(/ignore upper and lower case/);
  });

  it.runIf(isMysql)('a server without strict mode', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    const source = enc.protect(
      new DataSource({
        ...(await emptyDatabase()),
        entities: [A],
        extra: { connectionLimit: 1 },
      } as any),
    );
    closeLater(source);
    const connect = source.driver.connect.bind(source.driver);
    source.driver.connect = async () => {
      await connect();
      const { pool } = source.driver as any;
      await new Promise((done) => pool.query("SET sql_mode = ''", done));
    };
    await expect(source.initialize()).rejects.toThrow(/strict mode/);
  });

  it.runIf(isPostgres && isOld)('TypeORM 0.3 with another schema and a hash column', async () => {
    @Entity()
    class A {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ searchable: true }) code!: string;
    }
    await expect(start([A], { schema: 'other' })).rejects.toThrow(/error in TypeORM/);
  });
});

describe('definitions that work', () => {
  it('a base class in two tables, and an embedded class used twice', async () => {
    class Address {
      @enc.Column({ ...exact, nullable: true }) street!: string | null;
    }
    abstract class Base {
      @PrimaryGeneratedColumn() id!: number;
      @enc.Column({ unique: true, normalize: false }) code!: string;
      @Column(() => Address) home!: Address;
      @Column(() => Address) work!: Address;
    }
    @Entity('first')
    class First extends Base {}
    @Entity('second')
    class Second extends Base {}
    const { source } = await start([First, Second]);
    const make = { code: 'c', home: { street: 'h' }, work: { street: 'w' } };
    await source.getRepository(First).insert(make);
    await source.getRepository(Second).insert(make);
    expect(await source.getRepository(First).findOneBy({ code: 'c' })).toMatchObject(make);
    expect(await source.getRepository(Second).countBy({ work: { street: 'w' } })).toBe(1);
    expect(await source.getRepository(Second).countBy({ home: { street: 'w' } })).toBe(0);
    const [a] = await source.query('SELECT code FROM first');
    const [b] = await source.query('SELECT code FROM second');
    // The same value in two tables cannot be matched by its hash.
    expect(a.code.slice(0, 38)).not.toBe(b.code.slice(0, 38));
    await expect(source.query(`UPDATE second SET code = '${a.code}'`)).rejects.toThrow(
      UnsupportedQueryError,
    );
  });

  it('single table inheritance, versions, and a snake case name', async () => {
    @Entity('animals')
    @TableInheritance({ column: { type: 'varchar', name: 'kind' } })
    class Animal {
      @PrimaryGeneratedColumn() id!: number;
      @enc.Column({ ...exact, name: 'full_name' }) fullName!: string;
      @VersionColumn() version!: number;
    }
    @ChildEntity()
    class Dog extends Animal {
      @enc.Column({ ...exact, nullable: true }) trick!: string | null;
    }
    const { source } = await start([Animal, Dog]);
    await source.getRepository(Dog).save({ fullName: 'Rex', trick: 'roll' });
    const dog = await source.getRepository(Dog).findOneByOrFail({ trick: 'roll', fullName: 'Rex' });
    expect(dog).toMatchObject({ fullName: 'Rex', version: 1 });
    expect(await source.getRepository(Animal).findOneBy({ fullName: 'Rex' })).toBeInstanceOf(Dog);
    const [row] = await source.query('SELECT * FROM animals');
    expect(row.full_name_hash).toBe(row.full_name.slice(0, 38));
  });

  it('another context, which keeps values readable after a rename', async () => {
    @Entity('old_name')
    class Old {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    @Entity('new_name')
    class New {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column({ context: 'old_name.code' }) code!: string;
    }
    @Entity('new_name')
    class Wrong {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    const { source, options } = await start([Old]);
    await source.getRepository(Old).insert({ id: 1, code: 'x' });
    await source.query('ALTER TABLE old_name RENAME TO new_name');
    if (options.type === 'better-sqlite3' || options.type === 'sqljs') return; // in memory
    for (const [entity, ok] of [
      [New, true],
      [Wrong, false],
    ] as const) {
      const again = closeLater(
        enc.protect(new DataSource({ ...options, synchronize: false, entities: [entity] } as any)),
      );
      await again.initialize();
      const found = again.getRepository<any>(entity).findOneBy({ id: 1 });
      if (ok) expect((await found)?.code).toBe('x');
      else await expect(found).rejects.toMatchObject({ code: 'ERR_TFE_DECRYPT' });
      await again.destroy();
    }
  });

  it('entities without encrypted columns, and an EntitySchema beside them', async () => {
    const Thing = new EntitySchema<{ id: number; users: string }>({
      name: 'Thing',
      tableName: 'things',
      columns: { id: { type: 'int', primary: true }, users: { type: 'varchar' } },
    });
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column() code!: string;
    }
    const { source } = await start([Thing, User]);
    const things = source.getRepository(Thing);
    await things.save({ id: 1, users: 'a' }); // a column with the name of an encrypted table
    expect(await things.findBy({ users: 'a' })).toHaveLength(1);
    expect(await things.find({ order: { users: 'ASC' } })).toHaveLength(1);
  });

  it('the hash column cannot be used directly', async () => {
    @Entity('users')
    class User {
      @PrimaryColumn({ type: 'int' }) id!: number;
      @enc.Column(exact) code!: string;
    }
    const { source } = await start([User]);
    const users = source.getRepository<any>(User);
    await expect(users.findBy({ codeHash: 'x' })).rejects.toThrow(/filled by the database/);
    await users.insert({ id: 1, code: 'x', codeHash: 'y' });
    expect(await users.countBy({ code: 'x' })).toBe(1);
  });
});
