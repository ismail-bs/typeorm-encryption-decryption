/**
 * Connects the guard to one TypeORM data source.
 *
 * Responsibility: bind every encrypted column to its table, refuse entity
 * definitions that cannot work, and send every statement through the guard.
 * Depends on: `guard.ts`, `columns.ts`, `crypto.ts`, `errors.ts`, and the
 * inside of TypeORM named below. Used by: `encryption.ts`, `maintenance.ts`.
 *
 * What is wrapped, only on this one data source:
 * - `buildMetadatas()`: the entities are known, the database is connected, and
 *   no statement of the application has run yet;
 * - `driver.escapeQueryWithParameters()`: every query builder and repository
 *   makes its final SQL here. Needed besides the next one because TypeORM uses
 *   that SQL and its parameters as the key of the query cache. Sealed values
 *   all look the same there, so one user would get the cached row of another;
 * - `driver.createQueryRunner()`: `query()` and `stream()` of a query runner
 *   are the only way to the database, and `dropColumns()` gets another order;
 * - `driver.createSchemaBuilder()`: see `bindHashColumn` below;
 * - `createEntityManager()` and `createQueryBuilder()`: to keep readable values
 *   out of `EntityNotFoundError`, and to refuse a whole entity in a condition
 *   (`refuseEntities` below) before TypeORM makes a parameter of it. So the
 *   managers and builders of this data source have `findOneOrFail()`,
 *   `findOneByOrFail()`, `getOneOrFail()`, `clone()`, `where()`,
 *   `setFindOptions()` and the methods that give another builder wrapped.
 *
 * TypeORM 0.3 and 1.x are the same in all of these, except that the driver
 * calls its data source `connection` in 0.3.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getMetadataArgsStorage, InstanceChecker, type DataSource } from 'typeorm';
import { EncryptedColumn, SealedValue, specOf, type ColumnSpec } from './columns';
import { HASH_COLUMN_LENGTH } from './crypto';
import { EncryptionConfigError, UnsupportedQueryError } from './errors';
import {
  applyPlan,
  compile,
  hashExpression,
  quoteName,
  usesEncryptedTable,
  type GuardedTable,
  type Plan,
  refuseAlone,
  type Schema,
} from './guard';
import { tokenize, type Dialect } from './sql';

/** Drivers of TypeORM that are tested. */
const DIALECTS: Record<string, Dialect> = {
  postgres: 'postgres',
  mysql: 'mysql',
  mariadb: 'mysql',
  'better-sqlite3': 'sqlite',
  sqljs: 'sqlite',
};

/**
 * Marks the column that the database fills, in the options of TypeORM. A data
 * source without `protect()` puts this text into CREATE TABLE. That is an
 * error of the database, and its message shows this text.
 */
export const HASH_OF =
  'typeorm-encryption-decryption: this DataSource is not protected, use enc.protect()';

/** The property of the hash column of a property. */
export const hashProperty = (property: string): string => `${property}Hash`;

const PROTECTED = Symbol.for('typeorm-encryption-decryption/protected/1');

const wrong = (message: string): never => {
  throw new EncryptionConfigError(message);
};

/** Runs a statement as it is, past the guard. Only for SQL written in this package. */
export type RawQuery = (sql: string, params?: unknown[], structured?: boolean) => Promise<any>;

/** What the package knows about a protected data source. */
export interface Protection {
  schema: Schema;
  /** Runs SQL of this package past the guard, on a query runner of this data source. */
  raw(runner: object): RawQuery;
}

/** The protection of a data source, or an error if it has none. */
export function protectionOf(dataSource: unknown): Protection {
  const found = (dataSource as any)?.[PROTECTED];
  return (
    found ?? wrong('This DataSource is not protected. Pass the one that enc.protect() returned.')
  );
}

/** Wraps a data source. A second call changes nothing. */
export function protect<T extends DataSource>(dataSource: T): T {
  const source: any = dataSource;
  if (typeof source?.buildMetadatas !== 'function' || !source.driver) {
    wrong('Pass a TypeORM DataSource to protect().');
  }
  if (source[PROTECTED]) return dataSource;
  if (source.isInitialized) wrong('Call protect() before initialize().');
  const { type } = source.options;
  const dialect =
    (Object.hasOwn(DIALECTS, type) && DIALECTS[type]) ||
    wrong(
      `The database type "${type}" is not supported. Supported: ${Object.keys(DIALECTS).join(', ')}.`,
    );

  const guard = new DataSourceGuard({ dialect, tables: [] });
  Object.defineProperty(source, PROTECTED, { value: guard });
  const { driver } = source;

  const buildMetadatas = source.buildMetadatas.bind(source);
  source.buildMetadatas = async () => {
    guard.replaceSchema([]);
    await buildMetadatas();
    // Known by now: buildMetadatas() runs after the first connection.
    guard.replaceSchema(
      bindEntities(source, dialect, defaultSchemaOf(source, dialect)),
      defaultSchemaOf(source, dialect),
    );
    guard.entities = source.entityMetadatas.flatMap((metadata: any) =>
      metadata.columns
        .filter(isEncrypted)
        .flatMap((column: any) => [metadata.target, column.embeddedMetadata?.type])
        .filter((target: unknown) => typeof target === 'function'),
    );
    guard.entities = [...new Set(guard.entities)];
    await checkDatabase(source, dialect, guard);
  };

  const escape = driver.escapeQueryWithParameters.bind(driver);
  driver.escapeQueryWithParameters = (...args: unknown[]) => {
    const [sql, params] = escape(...args);
    refuseEntityLikes(source, params);
    guard.checkRepeated(sql, () =>
      escape(args[0], namesAsValues(args[1], dialect), withoutNames(args[2])),
    );
    return guard.check(sql, params);
  };

  const createSchemaBuilder = driver.createSchemaBuilder.bind(driver);
  driver.createSchemaBuilder = () => {
    const builder = createSchemaBuilder();
    for (const name of ['build', 'log']) {
      const original = builder[name].bind(builder);
      builder[name] = (...args: unknown[]) => schemaWork.run(true, () => original(...args));
    }
    return builder;
  };

  const createQueryRunner = driver.createQueryRunner.bind(driver);
  driver.createQueryRunner = (...args: unknown[]) => guard.wrapRunner(createQueryRunner(...args));
  hideValuesOfMissing(source);
  return dataSource;
}

// --- EntityNotFoundError ----------------------------------------------------------

const HIDDEN = '[encrypted value]';

const isPlainObject = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof Uint8Array) &&
  !SealedValue.is(value);

const isOperator = (value: any): boolean => InstanceChecker.isFindOperator(value);

/**
 * Every value replaced by the name of its parameter. TypeORM then writes the
 * same statement, with a list that says which name stands at which place.
 */
function namesAsValues(params: any, dialect: Dialect): Record<string, unknown> {
  const mark = (name: string, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(() => name);
    if (typeof value === 'function') return value; // it gives a piece of SQL
    // SQLite: TypeORM writes numbers into the SQL.
    return dialect === 'sqlite' && typeof value === 'number' ? value : name;
  };
  return Object.fromEntries(
    Object.entries(params ?? {}).map(([name, value]) => [name, mark(name, value)]),
  );
}

/** TypeORM 0.3: parameters without a name. Their value must not look like one. */
const withoutNames = (native: any): Record<string, unknown> =>
  Object.fromEntries(Object.keys(native ?? {}).map((key) => [key, Symbol(key)]));

/** Whether a find operator holds an object, such as a loaded entity, and not ids. */
const holdsObject = (value: any): boolean => {
  if (isOperator(value)) return holdsObject(value.value);
  if (Array.isArray(value)) return value.some(holdsObject);
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array)
  );
};

/**
 * Whether an object, read as an entity of `metadata`, has a value of an
 * encrypted column in it or in one of its relations: a post with its author.
 */
function holdsReadable(metadata: any, value: any, seen = new Set<unknown>()): boolean {
  if (isOperator(value)) return holdsReadable(metadata, value.value, seen);
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value); // user.posts[0].author === user
  if (Array.isArray(value)) return value.some((one) => holdsReadable(metadata, one, seen));
  return (
    metadata.columns.some(
      (column: any) => isEncrypted(column) && (column.getEntityValue(value) ?? null) !== null,
    ) ||
    metadata.relations.some((relation: any) =>
      // TypeORM keeps the loaded entity of a lazy relation in "__author__".
      [relation.propertyName, `__${relation.propertyName}__`].some((name) =>
        holdsReadable(relation.inverseEntityMetadata, value[name], seen),
      ),
    )
  );
}

/**
 * `findBy({ author: Equal(user) })`: TypeORM sends the whole entity as one
 * parameter. The database refuses it, but has seen every readable value then,
 * and quotes them in its error.
 *
 * `isFind`: the condition is in find options. There TypeORM compares every
 * column of a related object, and in `where()`, `update()` and `delete()` its id.
 */
function refuseEntities(metadata: any, where: any, isFind: boolean, prefix = ''): void {
  if (Array.isArray(where))
    return where.forEach((one) => refuseEntities(metadata, one, isFind, prefix));
  if (where === null || typeof where !== 'object' || isOperator(where)) return;
  for (const [name, value] of Object.entries<any>(where)) {
    const path = prefix + name;
    const relation = metadata.findRelationWithPropertyPath(path);
    if (relation && isOperator(value)) {
      if (
        holdsObject(value) &&
        (relation.inverseEntityMetadata.columns.some(isEncrypted) ||
          holdsReadable(relation.inverseEntityMetadata, value))
      ) {
        throw new UnsupportedQueryError(
          `${metadata.name}.${path} is compared with a whole entity that has encrypted columns. ` +
            'Compare its id: { ' +
            `${name}: { id: Equal(1) } }.`,
        );
      }
    } else if (relation) {
      const related = relation.inverseEntityMetadata;
      if (isFind) refuseLoaded(related, value, `${metadata.name}.${path}`, name);
      refuseEntities(related, value, isFind);
    } else if (JSON_TYPES.has(metadata.findColumnWithPropertyPath(path)?.type)) allowJson(value);
    else if (metadata.findEmbeddedWithPropertyPath(path))
      refuseEntities(metadata, value, isFind, `${path}.`);
  }
}

/**
 * `posts.findBy({ user })` with a loaded user: TypeORM compares all its columns.
 * The guard refuses one that cannot be searched, and would advise to make it
 * searchable, but what is meant is the id.
 */
function refuseLoaded(metadata: any, value: any, path: string, name: string): void {
  if (typeof value !== 'object' || value === null) return;
  const has = (column: any): boolean => {
    const own = column.getEntityValue(value) ?? null;
    return own !== null && !isOperator(own); // { id: 1, ssn: IsNull() } is not loaded
  };
  const hidden = metadata.columns.find(
    (column: any) => isEncrypted(column) && !column.transformer.spec.searchable && has(column),
  );
  if (!hidden || !metadata.primaryColumns.every(has)) return;
  const ids = metadata.primaryColumns
    .map(({ propertyPath }: any) => `${propertyPath}: ${name}.${propertyPath}`)
    .join(', ');
  throw new UnsupportedQueryError(
    `${path} is compared with a whole entity. TypeORM would compare all its columns, also ` +
      `${hidden.propertyPath}, which is encrypted and not searchable. Compare its id: ` +
      `{ ${name}: { ${ids} } }.`,
  );
}

const JSON_TYPES = new Set(['json', 'jsonb', 'simple-json']);
/** Objects that a condition compares with a JSON column, `findBy({ payload: { id: 1 } })`. */
const meantAsJson = new WeakSet<object>();

function allowJson(value: any): void {
  if (isOperator(value)) allowJson(value.value);
  else if (Array.isArray(value)) value.forEach(allowJson);
  else if (typeof value === 'object' && value !== null) meantAsJson.add(value);
}

/**
 * `where('p.author = :a', { a: { id: 1, email } })`: an entity from a DTO or a
 * cache, not made by TypeORM. Only for query builders, which make a text of the
 * values of JSON columns themselves, so an object is hardly ever meant there.
 */
function refuseEntityLikes(source: any, params: unknown): void {
  const objects = Object.values(params ?? {})
    .flat()
    .filter((value: any) => isPlainObject(value) && !meantAsJson.has(value));
  for (const value of objects as Record<string, unknown>[]) {
    const isLike = source.entityMetadatas.some(
      (metadata: any) =>
        metadata.columns.some(isEncrypted) &&
        metadata.primaryColumns.every(({ propertyName }: any) => propertyName in value) &&
        holdsReadable(metadata, value),
    );
    if (isLike) {
      throw new UnsupportedQueryError(
        'A parameter of this query looks like a whole entity that has encrypted columns. The ' +
          'database would get all its readable values. Use its id. If it is meant as JSON, pass ' +
          'JSON.stringify(value).',
      );
    }
  }
}

const isEncrypted = (column: any): boolean => column?.transformer instanceof EncryptedColumn;

/** The conditions of a search, without the values of encrypted columns. */
function withoutValues(metadata: any, criteria: any): unknown {
  if (Array.isArray(criteria)) return criteria.map((one) => withoutValues(metadata, one));
  if (criteria === null || typeof criteria !== 'object') return criteria;
  const clean = (path: string, value: any): unknown => {
    const column = metadata.findColumnWithPropertyPath(path);
    if (isEncrypted(column)) return HIDDEN;
    const relation = metadata.findRelationWithPropertyPath(path);
    // Equal(user): a whole entity can be in the operator.
    if (relation && isOperator(value)) return '[hidden]';
    if (relation) return withoutValues(relation.inverseEntityMetadata, value);
    if (metadata.findEmbeddedWithPropertyPath(path) && value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([name, inner]) => [name, clean(`${path}.${name}`, inner)]),
      );
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(criteria).map(([name, value]) => [name, clean(name, value)]),
  );
}

/**
 * `findOneByOrFail({ email })` puts its conditions into the message of its
 * error, and applications log such messages.
 */
function hideValuesOfMissing(source: any): void {
  const rethrow = (error: any, clean: (criteria: any) => unknown): never => {
    if (error?.name !== 'EntityNotFoundError') throw error;
    throw new error.constructor(error.entityClass, clean(error.criteria));
  };
  const wrapManager = (manager: any): any => {
    const findOneOrFail = manager.findOneOrFail.bind(manager);
    manager.findOneOrFail = (entity: unknown, options: unknown) =>
      findOneOrFail(entity, options).catch((error: unknown) =>
        rethrow(error, (criteria) => ({
          ...criteria,
          where: withoutValues(source.getMetadata(entity), criteria?.where),
        })),
      );
    const findOneByOrFail = manager.findOneByOrFail.bind(manager);
    manager.findOneByOrFail = (entity: unknown, where: unknown) =>
      findOneByOrFail(entity, where).catch((error: unknown) =>
        rethrow(error, (criteria) => withoutValues(source.getMetadata(entity), criteria)),
      );
    return manager;
  };
  const wrapped = new WeakSet<object>();
  const wrapBuilder = (builder: any): any => {
    if (wrapped.has(builder)) return builder;
    wrapped.add(builder);
    const check = (where: unknown, isFind: boolean): void => {
      const alias = builder.expressionMap.mainAlias;
      if (alias?.hasMetadata) refuseEntities(alias.metadata, where, isFind);
    };
    for (const name of ['where', 'andWhere', 'orWhere', 'setFindOptions']) {
      const original = builder[name]?.bind(builder);
      if (!original) continue;
      builder[name] = (first: any, ...rest: unknown[]) => {
        const isFind = name === 'setFindOptions';
        check(isFind ? first?.where : first, isFind);
        return original(first, ...rest);
      };
    }
    // These give another builder for the same query.
    // The last one also makes the builders of Brackets and subQuery().
    for (const name of [
      ...['select', 'insert', 'update', 'delete', 'softDelete', 'restore', 'createQueryBuilder'],
    ]) {
      const original = builder[name]?.bind(builder);
      if (original) builder[name] = (...args: unknown[]) => wrapBuilder(original(...args));
    }
    const getOneOrFail = builder.getOneOrFail?.bind(builder);
    if (!getOneOrFail) return builder;
    builder.getOneOrFail = () =>
      getOneOrFail().catch((error: unknown) =>
        // Nothing here says which parameter belongs to which column, or to a subquery.
        rethrow(error, (parameters) =>
          source.entityMetadatas.some((metadata: any) => metadata.columns.some(isEncrypted))
            ? Object.fromEntries(Object.keys(parameters ?? {}).map((name) => [name, '[hidden]']))
            : parameters,
        ),
      );
    const clone = builder.clone.bind(builder);
    builder.clone = () => wrapBuilder(clone());
    return builder;
  };
  const createEntityManager = source.createEntityManager.bind(source);
  source.createEntityManager = (...args: unknown[]) => wrapManager(createEntityManager(...args));
  wrapManager(source.manager);
  const createQueryBuilder = source.createQueryBuilder.bind(source);
  source.createQueryBuilder = (...args: unknown[]) => wrapBuilder(createQueryBuilder(...args));
}

/** Longer statements are bulk inserts, which are rarely the same twice. */
const CACHED_LENGTH = 20_000;
const CACHED_PLANS = 500;

class DataSourceGuard implements Protection {
  /** Classes with encrypted columns. */
  entities: (new () => unknown)[] = [];
  private readonly plans = new Map<string, Plan>();
  /** Statements that this guard wrote, by their list of parameters. */
  private readonly approved = new WeakMap<object, { sql: string; plan: Plan; values: unknown[] }>();
  private readonly rawQueries = new WeakMap<object, RawQuery>();

  constructor(public schema: Schema) {}

  replaceSchema(tables: GuardedTable[], defaultSchema?: string): void {
    this.schema = { ...this.schema, tables, defaultSchema };
    this.plans.clear();
  }

  private plan(sql: string): Plan {
    const known = this.plans.get(sql);
    if (known) return known;
    const plan = compile(sql, this.schema);
    if (sql.length <= CACHED_LENGTH) {
      if (this.plans.size >= CACHED_PLANS) {
        this.plans.delete(this.plans.keys().next().value as string);
      }
      this.plans.set(sql, plan);
    }
    return plan;
  }

  /** An entity with encrypted columns, or anything that holds one: a post with its author. */
  private holdsEntity(value: unknown, seen = new Set<unknown>()): boolean {
    if (typeof value !== 'object' || value === null || seen.has(value)) return false;
    if (value instanceof Date || value instanceof Uint8Array || SealedValue.is(value)) return false;
    for (const entity of this.entities) if (value instanceof entity) return true;
    seen.add(value);
    return Object.values(value).some((one) => this.holdsEntity(one, seen));
  }

  /**
   * `:e IS NULL OR u.email = :e`: MySQL and SQLite have a parameter of its own for
   * every use of the name, so only TypeORM knows that they are the same.
   * By the name and never by the value: a query must not depend on its values.
   */
  checkRepeated(sql: string, withNames: () => [string, unknown[]]): void {
    let plan: Plan;
    try {
      plan = this.plan(sql);
    } catch {
      return; // check() says what is wrong with it
    }
    if (!plan.alone?.size) return;
    const [again, names] = withNames();
    // A function in the parameters gave other SQL this time: the places do not match.
    if (again !== sql) return;
    const searched = new Set(
      plan.parts.flatMap((part) =>
        part.kind === 'search' ? part.params.flatMap((index) => names[index]) : [],
      ),
    );
    for (const index of plan.alone) {
      for (const name of [names[index]].flat()) if (searched.has(name)) refuseAlone(String(name));
    }
  }

  /** The statement as it may go to the database. Throws if it may not. */
  check(sql: string, params: unknown[] | undefined): [string, unknown[] | undefined] {
    return this.examine(sql, params).statement;
  }

  private examine(
    sql: string,
    params: unknown[] | undefined,
  ): { statement: [string, unknown[] | undefined]; plan: Plan } {
    // Query builders pass here twice: escapeQueryWithParameters(), then query().
    const before = params ? this.approved.get(params) : undefined;
    // Compared one by one: the application can have put another value into the list.
    if (before?.sql === sql && isSameList(before.values, params as unknown[])) {
      return { statement: [sql, params], plan: before.plan };
    }
    if (params && Object.values(params).some((value) => this.holdsEntity(value))) {
      throw new UnsupportedQueryError(
        'A parameter of this query is or holds a whole entity that has encrypted columns. The ' +
          'database would get all its readable values. Use its id. If you want to store them ' +
          'readable, pass JSON.stringify(value).',
      );
    }
    const plan = this.plan(sql);
    // mysql2 with "stringifyObjects: false" makes email = 'readable' of SET ? and { email }.
    if (plan.guarded && params && this.schema.dialect === 'mysql') {
      if (Object.values(params).some(isPlainObject)) {
        throw new UnsupportedQueryError(
          'An object is a parameter of a query on a table with encrypted columns. Pass its values one by one.',
        );
      }
    }
    const statement = applyPlan(sql, params, plan, this.schema.dialect);
    if (statement[1] && statement[1] !== params) {
      this.approved.set(statement[1], { sql: statement[0], plan, values: [...statement[1]] });
    }
    return { statement, plan };
  }

  raw(runner: object): RawQuery {
    return this.rawQueries.get(runner) ?? wrong('This query runner belongs to another DataSource.');
  }

  wrapRunner(runner: any): any {
    // SQLite has one query runner and returns it every time.
    if (this.rawQueries.has(runner)) return runner;
    const query = runner.query.bind(runner);
    this.rawQueries.set(runner, query);
    // While verify() asks the database, later statements of the same connection
    // wait. Otherwise they overtake the first one: Promise.all([insert(user),
    // insert(post)]) in a transaction would break a foreign key, once per start.
    let line: Promise<void> | undefined;
    const waitForTurn = (
      columns: EncryptedColumn[],
      searched: EncryptedColumn[],
    ): Promise<void> => {
      const turn = (line ?? Promise.resolve()).then(async () => {
        for (const column of columns) if (!column.verified) await this.verify(column, query);
        for (const column of searched)
          if (!column.looked) await this.lookForOldValues(column, query);
      });
      const end = turn.catch(() => {});
      line = end;
      void end.then(() => {
        if (line === end) line = undefined;
      });
      return turn;
    };
    const prepare = async (sql: string, params?: unknown[]): Promise<[string, unknown[]?]> => {
      const { statement, plan } = this.examine(sql, params);
      const unknown = [...plan.uses].filter((column) => column.hashColumn && !column.verified);
      // Only for a search: a login that may only INSERT cannot read the column.
      const searched = plan.parts.flatMap((part) => {
        const column =
          part.kind === 'search' ? part.column : part.kind === 'param' ? part.hashOf : undefined;
        return column && !column.looked ? [column] : [];
      });
      if (line || unknown.length > 0 || searched.length > 0) await waitForTurn(unknown, searched);
      return statement;
    };
    runner.query = async (sql: string, params?: unknown[], ...rest: unknown[]) => {
      const [text, values] = await prepare(sql, params);
      return query(text, values, ...rest);
    };
    // TypeORM drops columns in the order of the entity. A database refuses to drop
    // the encrypted column while the hash column is still made from it.
    const dropColumns = runner.dropColumns.bind(runner);
    runner.dropColumns = (table: unknown, columns: any[], ...rest: unknown[]) => {
      const isHash = (column: any): boolean =>
        column?.generatedType === 'STORED' && String(column.length) === String(HASH_COLUMN_LENGTH);
      const others = columns.filter((column) => !isHash(column));
      return dropColumns(table, [...columns.filter(isHash), ...others], ...rest);
    };
    if (runner.stream) {
      const stream = runner.stream.bind(runner);
      runner.stream = async (sql: string, params?: unknown[], ...rest: unknown[]) => {
        const [text, values] = await prepare(sql, params);
        return stream(text, values, ...rest);
      };
    }
    return runner;
  }

  /**
   * Asks the database once whether it fills the hash column. With an ordinary
   * column of that name (from a hand-written migration), searches would find
   * nothing and unique values would not be unique, without an error.
   */
  private async verify(column: EncryptedColumn, query: RawQuery): Promise<void> {
    const table = this.schema.tables.find(({ columns }) => columns.get(column.name) === column);
    if (!table) return;
    const found = await generatedExpression(table, column, this.schema.dialect, query);
    // No such column: the database will say so itself, in the next statement.
    if (found === undefined) return;
    // MySQL 8 gives letters outside of ASCII in a broken form ("Gr\u00c3\u00b6\u00c3\u0178e"), so any will do.
    const compact = (sql: string): string =>
      sql
        .replace(/["`\s\\]/g, '')
        // Before toLowerCase(), which makes two letters of one: "\u0130".
        .replace(this.schema.dialect === 'mysql' ? /[\u0080-\uffff]+/g : /(?!)/, '*')
        .toLowerCase();
    const text = compact(found).replace(/::text|::charactervarying/g, '');
    const name = compact(column.name);
    const expected = [
      `left(${name},${HASH_COLUMN_LENGTH})`,
      `left((${name}),${HASH_COLUMN_LENGTH})`,
      `substr(${name},1,${HASH_COLUMN_LENGTH})`,
    ];
    if (!expected.includes(text)) {
      wrong(
        `The column "${column.hashColumn}" of the table "${table.name}" is not filled by the database ` +
          `from "${column.name}", so searches would find nothing. Create it with a migration made by ` +
          'migration:generate, or with synchronize.',
      );
    }
    column.verified = true;
  }

  /**
   * Values from before the column was searchable have no hash, those from before
   * another search key a different one. A search that misses them reads none of
   * them, so it cannot warn either. Looks only
   * at the first rows: the oldest ones, in most tables, and quick in every table.
   */
  private async lookForOldValues(column: EncryptedColumn, query: RawQuery): Promise<void> {
    const { dialect, tables } = this.schema;
    const table = tables.find(({ columns }) => columns.get(column.name) === column);
    if (!table) return;
    column.looked = true;
    const quote = (name: string): string => quoteName(name, dialect);
    const from = [table.schema, table.name]
      .flatMap((part) => (part ? [quote(part)] : []))
      .join('.');
    const order = table.keys?.length ? ` ORDER BY ${table.keys.map(quote).join(', ')}` : '';
    const rows = await query(
      `SELECT DISTINCT substr(t.s, 1, 6) AS head, substr(t.s, 39, 8) AS id FROM
         (SELECT substr(${quote(column.name)}, 1, 46) AS s FROM ${from}${order} LIMIT 100) t
       WHERE t.s LIKE 'tfe1.%'`,
    );
    const known = column.spec.ring().searchKeyIds;
    if (rows.some(({ head }: any) => head === 'tfe1..')) column.warnAboutMissingHash();
    if (rows.some(({ head, id }: any) => head !== 'tfe1..' && !known.includes(id))) {
      column.warnAboutOtherSearchKey();
    }
  }
}

const isSameList = (a: unknown[], b: unknown[]): boolean =>
  a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

/** How the database fills the hash column. Undefined: there is no such column. Empty: it does not. */
async function generatedExpression(
  table: GuardedTable,
  column: EncryptedColumn,
  dialect: Dialect,
  query: RawQuery,
): Promise<string | undefined> {
  if (dialect === 'postgres') {
    const path = [table.schema, table.name]
      .filter((part) => part !== undefined)
      .map((part) => `"${part.replaceAll('"', '""')}"`)
      .join('.');
    const [row] = await query(
      `SELECT CASE WHEN a.attgenerated = '' THEN '' ELSE pg_get_expr(d.adbin, d.adrelid) END AS "expression"
       FROM pg_catalog.pg_attribute a
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
      [path, column.hashColumn],
    );
    return row && String(row.expression ?? '');
  }
  if (dialect === 'mysql') {
    const [row] = await query(
      'SELECT GENERATION_EXPRESSION AS `expression` FROM information_schema.COLUMNS ' +
        'WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [table.schema ?? null, table.name, column.hashColumn],
    );
    return row && String(row.expression ?? '');
  }
  const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
  const prefix = table.schema === undefined ? '' : `${quote(table.schema)}.`;
  const columns: any[] = await query(`PRAGMA ${prefix}table_xinfo(${quote(table.name)})`);
  const row = columns.find(({ name }) => name === column.hashColumn);
  if (!row) return undefined;
  if (row.hidden !== 2 && row.hidden !== 3) return ''; // 2 and 3: generated
  const [{ sql }] = await query(
    `SELECT sql FROM ${prefix}sqlite_master WHERE type = 'table' AND lower(name) = lower(?)`,
    [table.name],
  );
  const compact = (text: string): string => text.toLowerCase().replace(/\s/g, '');
  const expected = hashExpression(column.name, 'sqlite', HASH_COLUMN_LENGTH);
  const start = compact(quote(column.hashColumn as string));
  return compact(sql).includes(`${start}varchar(38)as(${compact(expected)})`) ||
    compact(sql).includes(`${start}varchar(38)generatedalwaysas(${compact(expected)})`)
    ? expected
    : '';
}

/** Settings of the server under which encrypted columns are not safe. */
async function checkDatabase(source: any, dialect: Dialect, guard: DataSourceGuard): Promise<void> {
  if (dialect !== 'mysql' || !guard.schema.tables.some(({ columns }) => columns.size > 0)) return;
  const runner = source.createQueryRunner();
  try {
    const [row] = await guard.raw(runner)('SELECT @@SESSION.sql_mode AS `mode`');
    if (!/STRICT_(TRANS|ALL)_TABLES/.test(row.mode)) {
      wrong(
        'This MySQL or MariaDB server does not use strict mode (sql_mode). It would cut encrypted ' +
          'values that are too long without an error, and they could never be decrypted. Add ' +
          'STRICT_TRANS_TABLES to sql_mode.',
      );
    }
  } finally {
    await runner.release();
  }
}

// --- Entities ---------------------------------------------------------------------

/** Set while TypeORM compares or changes the tables. */
const schemaWork = new AsyncLocalStorage<boolean>();

/** Where the database looks for a table without a schema or database in front. */
const defaultSchemaOf = ({ driver }: any, dialect: Dialect): string | undefined =>
  dialect === 'postgres' ? driver.searchSchema : dialect === 'mysql' ? driver.database : undefined;

/** Binds every encrypted column of every entity to its table. Returns what the guard must know. */
function bindEntities(source: any, dialect: Dialect, defaultSchema?: string): GuardedTable[] {
  const metadatas: any[] = source.entityMetadatas;
  const tables = new Map<string, GuardedTable>();
  for (const metadata of metadatas) {
    const { tablePath, tableName } = metadata;
    const written = tablePath === tableName ? undefined : tablePath.slice(0, -tableName.length - 1);
    // "users" and "public.users" are one table, also if an entity says it and another does not.
    const schema = written === defaultSchema ? undefined : written;
    const known = [...tables.values()].find(
      (table) => table.name === tableName && table.schema === schema,
    );
    known?.paths?.add(tablePath);
    tables.set(
      tablePath,
      known ?? {
        name: tableName,
        schema,
        columns: new Map(),
        paths: new Set([tablePath]),
        keys: metadata.primaryColumns.map((column: any) => column.databaseName),
        names: new Set(),
      },
    );
    const { names } = tables.get(tablePath) as GuardedTable;
    for (const { databaseName } of metadata.columns) names?.add(databaseName);
  }
  const specs = new Map<EncryptedColumn, ColumnSpec>();

  for (const metadata of metadatas) {
    checkDefinedOnce(metadata);
    const { columns } = tables.get(metadata.tablePath) as GuardedTable;
    for (const column of metadata.columns) {
      const spec = specOf(column.transformer);
      if (!spec) {
        if (Array.isArray(column.transformer) && column.transformer.some(specOf)) {
          wrong(`${where(metadata, column)}: an encrypted column cannot have other transformers.`);
        }
        continue;
      }
      checkColumn(metadata, column, spec, dialect);
      const hash = spec.searchable ? bindHashColumn(metadata, column, dialect) : undefined;
      const known = columns.get(column.databaseName);
      if (known) {
        // Two entities for one table, or a child entity.
        if (!sameSpec(specs.get(known) as ColumnSpec, spec)) {
          wrong(`${where(metadata, column)} is encrypted with different options in two entities.`);
        }
        if ((spec.context ?? contextOf(metadata, column)) !== known.context) {
          // Else the order of the imports would decide what the values are bound to.
          wrong(
            `${where(metadata, column)}: two entities of this table write its schema or database in ` +
              `different ways. Write it in the same way, or set "context: '${known.context}'" in both.`,
          );
        }
        column.transformer = known;
        continue;
      }
      const context = spec.context ?? contextOf(metadata, column);
      const bound = new EncryptedColumn(spec, context, column.databaseName, hash);
      bound.required = !column.isNullable;
      specs.set(bound, spec);
      columns.set(column.databaseName, bound);
      column.transformer = bound;
    }
  }

  for (const metadata of metadatas) {
    checkEntity(source, metadata, tables, dialect);
  }
  const guarded = [...new Set(tables.values())];
  const names = new Set(
    guarded.filter(({ columns }) => columns.size > 0).map(({ name }) => name.toLowerCase()),
  );
  const isOld = !('dataSource' in source.driver);
  const { schema } = source.options;
  const hasHash = guarded.some(({ columns }) => [...columns.values()].some((c) => c.hashColumn));
  if (isOld && dialect === 'postgres' && schema && schema !== 'public' && hasHash) {
    // TypeORM 0.3 looks for the expressions of generated columns under
    // "public", does not find them, and drops and creates the column again at
    // every synchronize and in every generated migration.
    wrong(
      `Searchable columns do not work with TypeORM 0.3 and the option "schema: '${schema}'", because ` +
        'of an error in TypeORM that is fixed in 1.0. Use TypeORM 1, or write the schema in ' +
        '@Entity({ schema }). If the columns hold values already, set their option "context" to ' +
        "the old name as well, for example 'users.email'.",
    );
  }
  checkContexts(guarded);
  return guarded.filter(({ name }) => names.has(name.toLowerCase()));
}

/**
 * With one context, a value of one column could be moved to the other one and
 * would still be read, and equal values would have equal hashes in both.
 */
function checkContexts(tables: GuardedTable[]): void {
  const known = new Map<string, string>();
  for (const { schema, name, columns } of tables) {
    for (const column of columns.values()) {
      const path = [schema, name, column.name].filter(Boolean).join('.');
      const other = known.get(column.context);
      if (other !== undefined) {
        wrong(
          `${other} and ${path} are bound to the same context "${column.context}", so a value of ` +
            'one could be moved to the other. Set another "context" for the one that has no ' +
            'values yet.',
        );
      }
      known.set(column.context, path);
    }
  }
}

const where = (metadata: any, column: any): string =>
  `${metadata.tableName}.${column.databaseName}`;

const sameSpec = (a: ColumnSpec, b: ColumnSpec): boolean =>
  a === b ||
  (a.type === b.type &&
    a.searchable === b.searchable &&
    a.normalize === b.normalize &&
    a.context === b.context &&
    a.ring === b.ring);

/**
 * What the values of a column are bound to: `users.email`, with the schema or
 * database first if the entity names one. The options of the data source, also
 * `entityPrefix`, are left out: they differ between test and production, the
 * values must not.
 */
function contextOf(metadata: any, column: any): string {
  let owner = metadata;
  while (owner.tableMetadataArgs.type === 'entity-child' && owner.parentEntityMetadata) {
    owner = owner.parentEntityMetadata;
  }
  const { schema, database } = owner.tableMetadataArgs;
  return (
    [
      database,
      schema === 'public' ? undefined : schema,
      metadata.tableNameWithoutPrefix,
      column.databaseName,
    ]
      .filter(Boolean)
      // Escaped: a dot in a name does not lead to the context of another column.
      .map((name: string) => name.replace(/[\\.]/g, '\\$&'))
      .join('.')
  );
}

/** Options of TypeORM that cannot work on an encrypted column. */
function checkColumn(metadata: any, column: any, spec: ColumnSpec, dialect: Dialect): void {
  const name = where(metadata, column);
  if (column.isPrimary) wrong(`${name}: a primary key cannot be encrypted.`);
  if (column.isArray) wrong(`${name}: use "type: 'json'" to encrypt a list.`);
  if (column.default !== undefined && column.default !== null) {
    wrong(`${name}: a "default" would be stored as a readable value.`);
  }
  if (
    column.isVersion ||
    column.isDiscriminator ||
    column.isGenerated ||
    column.asExpression ||
    column.collation ||
    column.isTreeLevel ||
    column.isObjectId
  ) {
    wrong(`${name}: this kind of column cannot be encrypted.`);
  }
  if (dialect === 'mysql') {
    column.type = 'longtext'; // "text" ends at 65,535 bytes here
    if (spec.searchable && spec.type === 'text' && spec.normalize === undefined) {
      wrong(
        `${name}: MySQL and MariaDB ignore upper and lower case when they compare texts, an ` +
          'encrypted column does not. Choose: "normalize: (value) => value.toLowerCase()" to ' +
          'ignore it in searches and unique values, or "normalize: false" to compare exactly.',
      );
    }
  }
}

/**
 * Prepares the second column, which the database fills with the search hash.
 *
 * TypeORM must know it when it creates tables, and must not know it the rest
 * of the time: it would read the column back after every insert and update, and
 * show it in the entities. `isVirtual` hides it in entities; the expression is
 * only visible during schema work.
 */
function bindHashColumn(metadata: any, column: any, dialect: Dialect): string {
  const path = hashProperty(column.propertyPath);
  const hash = metadata.columns.find((other: any) => other.propertyPath === path);
  if (hash?.asExpression !== HASH_OF) {
    return hash?.isVirtual && hash.generatedType === 'STORED'
      ? hash.databaseName
      : wrong(
          `${metadata.tableName}.${path} is needed for the search hash of ${where(metadata, column)}. ` +
            'Give your own property another name.',
        );
  }
  if (dialect === 'postgres' && Buffer.byteLength(hash.databaseName) > 63) {
    // PostgreSQL cuts longer names, and synchronize would then create it again every time.
    wrong(
      `The name "${hash.databaseName}" of the hash column of ${where(metadata, column)} is longer ` +
        'than the 63 bytes that PostgreSQL allows. Give the column a shorter "name".',
    );
  }
  const expression = hashExpression(column.databaseName, dialect, HASH_COLUMN_LENGTH);
  hash.isVirtual = true;
  Object.defineProperty(hash, 'asExpression', {
    configurable: true,
    enumerable: true,
    get: () => (schemaWork.getStore() ? expression : undefined),
  });
  hash.transformer = {
    to: () => {
      throw new UnsupportedQueryError(
        `${where(metadata, hash)} is filled by the database. Search in ${where(metadata, column)}.`,
      );
    },
    from: (value: unknown) => value,
  };
  return hash.databaseName;
}

const parents = (target: unknown): unknown[] => {
  const found: unknown[] = [];
  for (let one = target; typeof one === 'function' && one !== Function.prototype;) {
    found.push(one);
    one = Object.getPrototypeOf(one);
  }
  return found;
};

/**
 * `@Column()` and `@enc.Column()` on one property, or a base class and its
 * child that define the same one: TypeORM keeps one of them without a word,
 * and it can be the one that stores readable values.
 */
function checkDefinedOnce(metadata: any): void {
  for (const column of metadata.columns) {
    const target = column.embeddedMetadata ? column.embeddedMetadata.type : metadata.target;
    const classes = new Set([...parents(target), ...parents(column.target)]);
    const definitions = getMetadataArgsStorage().columns.filter(
      ({ propertyName, target: owner }) =>
        propertyName === column.propertyName && classes.has(owner),
    );
    const isOurs = ({ options }: any): boolean =>
      specOf(options.transformer) !== undefined || options.asExpression === HASH_OF;
    if (definitions.length > 1 && definitions.some(isOurs)) {
      wrong(
        `${metadata.tableName}.${column.propertyPath} is defined more than once, with @enc.Column() ` +
          'and another decorator, or in a base class and in its child. Keep one definition. (The ' +
          `name "${hashProperty('email')}" is taken by a searchable "email".)`,
      );
    }
  }
}

/** Whether a piece of SQL has this name in it. Not a search in the text: "stage" is not "age". */
function mentions(sql: string, name: string, dialect: Dialect): boolean {
  const wanted = name.toLowerCase();
  try {
    return tokenize(sql, dialect).some(
      ({ kind, text, start }) =>
        text.toLowerCase() === wanted &&
        // MySQL with the setting ANSI_QUOTES, and SQLite, read some texts as names.
        (kind === 'name' || kind === 'word' || (kind === 'string' && sql[start] === '"')),
    );
  } catch {
    return sql.toLowerCase().includes(wanted);
  }
}

/** Things around the columns that would work with ciphertext, or with readable values. */
function checkEntity(
  source: any,
  metadata: any,
  tables: Map<string, GuardedTable>,
  dialect: Dialect,
): void {
  const { columns } = tables.get(metadata.tablePath) as GuardedTable;
  const reads = (expression: unknown): string | undefined =>
    typeof expression === 'string'
      ? [...columns.keys()].find((name) => mentions(expression, name, dialect))
      : undefined;
  const hashNames = new Set([...columns.values()].map(({ hashColumn }) => hashColumn));

  if (metadata.tableType === 'view') {
    const { expression } = metadata;
    const sql: string =
      typeof expression === 'function' ? expression(source).getQuery() : String(expression ?? '');
    if (usesEncryptedTable(sql, { dialect, tables: [...new Set(tables.values())] })) {
      wrong(`The view "${metadata.tableName}" reads a table that has encrypted columns.`);
    }
  }
  for (const column of metadata.columns) {
    const name = where(metadata, column);
    if (column.asExpression === HASH_OF) {
      wrong(`${name} belongs to an encrypted column that another definition replaced.`);
    }
    if (columns.has(column.databaseName) && !isEncrypted(column)) {
      wrong(`${name} is encrypted in one entity and not in another.`);
    }
    if (isEncrypted(column.referencedColumn)) {
      wrong(`${name}: a relation cannot use an encrypted column.`);
    }
    if (isEncrypted(column) && column.relationMetadata) {
      wrong(`${name}: the column of a relation cannot be encrypted.`);
    }
    if (!hashNames.has(column.databaseName) && reads(column.asExpression)) {
      wrong(`${name} is calculated from an encrypted column.`);
    }
  }
  for (const check of [...metadata.checks, ...metadata.exclusions]) {
    const name = reads(check.expression);
    if (name) wrong(`A CHECK or EXCLUDE of "${metadata.tableName}" reads the encrypted "${name}".`);
  }
  for (const index of metadata.indices) {
    if (reads(index.where)) {
      wrong(`The "where" of an index of "${metadata.tableName}" reads an encrypted column.`);
    }
  }
  const lists = [...metadata.indices, ...metadata.uniques, ...metadata.ownUniques];
  for (const { columns: listed } of lists) {
    const column = listed.find(isEncrypted);
    if (column) {
      wrong(
        `${where(metadata, column)}: an index or unique rule on it does not work. Use ` +
          `@enc.Column({ unique: true }) or { searchable: true }. For several columns together, ` +
          `name "${hashProperty(column.propertyPath)}" instead.`,
      );
    }
  }
  if (dialect === 'mysql' && source.options.type === 'mysql' && hashNames.size > 0) {
    // MariaDB answers as "mysql" too, but TypeORM then writes SQL that it rejects.
    if (source.driver.version && /maria/i.test(source.driver.version)) {
      wrong('This server is MariaDB. Set "type: \'mariadb\'" in the options of the DataSource.');
    }
  }
}
