/**
 * Does the guard see every use of an encrypted table, and only those?
 *
 * The database is the judge. Random statements name a table that does not
 * exist. If the database says that it misses this table, the guard must have
 * seen it too. If the database finds nothing wrong, the name was only a column
 * or an alias there, and the guard should call the statement ordinary.
 *
 * TFE_SEED and TFE_SHAPES change the seed and the number of statements.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { EncryptedColumn } from '../src/columns';
import { compile, type Schema } from '../src/guard';
import { randomSource } from './support/twins';
import { closeAll, isMysql, isPostgres, isSqlite, open } from './support/connect';

const SEED = Number(process.env.TFE_SEED ?? 1);
const SHAPES = Number(process.env.TFE_SHAPES ?? 3000);
const { chance, pick } = randomSource(SEED);

const dialect = isPostgres ? 'postgres' : isMysql ? 'mysql' : 'sqlite';
const quote = (name: string): string => (isMysql ? `\`${name}\`` : `"${name}"`);
/** Names of the encrypted table. Each is also a column of the ordinary table "a". */
const NAMES = [
  'people',
  'user',
  'order',
  'status',
  'type',
  'offset',
  'set',
  'conflict',
  'key',
  'name',
];
const ALIASES =
  'x y z offset returning conflict set limit fetch for update duplicate values type name status key only temp first of rollback ignore quick nowait share action do no table_x tail event plan lateral skip locked partition user rows'.split(
    ' ',
  );

let source: DataSource;
beforeAll(async () => {
  source = (await open([])).source;
  const columns = NAMES.map((name) => `${quote(name)} int`).join(', ');
  for (const table of ['a', 'b']) await source.query(`CREATE TABLE ${table} (id int, ${columns})`);
});
afterAll(closeAll);

/** One random statement. `name`: of the missing table, as it is written. */
function statement(name: string): string {
  // PostgreSQL: user without quotes is the name of the login.
  const n = () => (chance(0.6) || (isPostgres && name === 'user') ? quote(name) : name);
  const space = () => (chance(0.93) ? ' ' : pick(['\n', ' /* x */ ', ' -- y\n', '\t']));
  const number = () => pick(['1', '2', '1.0', '1e1', '.5', '0x1']) + (chance(0.95) ? ' ' : '');
  let depth = 0;
  const aliases: string[] = [];
  const alias = (): string => {
    const own = chance(0.5) ? pick(ALIASES) : `t${aliases.length}`;
    aliases.push(own);
    return (chance(0.4) ? ' AS ' : ' ') + (chance(0.2) ? quote(own) : own);
  };
  const column = (): string => {
    const of = aliases.length > 0 && chance(0.7) ? `${pick(aliases)}.` : '';
    return of + (chance(0.35) ? n() : 'id');
  };
  const value = (): string =>
    pick([
      column,
      column,
      column,
      number,
      number,
      () => `(${column()})`,
      () => `COALESCE(${column()}, ${column()})`,
      () => `CASE WHEN ${column()} = 1 THEN ${column()} ELSE 1 END`,
      () => (isSqlite ? column() : `EXTRACT(YEAR FROM ${isMysql ? 'NOW()' : 'now()'})`),
      () => (isSqlite ? column() : `POSITION('a' IN 'ab')`),
      () => (depth < 2 ? `(SELECT MAX(id) FROM ${items()})` : '1'),
    ])();
  const condition = (): string =>
    pick([
      () => `${value()} = ${value()}`,
      () => `${value()} = ${value()}`,
      () => `${column()} IS NOT NULL`,
      () => `${column()} BETWEEN ${number()} AND ${value()}`,
      () => `${column()} IN (1, ${column()})`,
      () => (depth < 2 ? `${column()} IN (${select()})` : '1 = 1'),
      () => (depth < 2 ? `EXISTS (${select()})` : '1 = 1'),
      () => (isSqlite ? `${column()} IN ${chance(0.5) ? n() : 'b'}` : '1 = 1'),
      () => `${condition()} AND ${condition()}`,
      () =>
        isMysql ? '1 = 1' : `${column()} IS ${chance(0.5) ? 'NOT ' : ''}DISTINCT FROM ${column()}`,
    ])();
  const table = (): string => (chance(0.22) ? n() : pick(['a', 'b']));
  const item = (): string => {
    const hint = isMysql && chance(0.05) ? ' USE INDEX ()' : '';
    if (depth < 2 && chance(0.12)) return `(${select()})${alias()}`;
    if (chance(0.07)) return `(${items()})`;
    if (isPostgres && chance(0.05)) return `ONLY ${table()}${alias()}`;
    if (isMysql && chance(0.04))
      return `{ ${pick(['OJ', 'foo'])} ${table()}${alias()} LEFT JOIN b${alias()} ON 1 = 1 }`;
    return table() + (chance(0.75) ? alias() : '') + hint;
  };
  const items = (): string => {
    let text = item();
    while (chance(0.4)) {
      const joins = ['JOIN', 'LEFT JOIN', 'INNER JOIN', ...(isMysql ? ['STRAIGHT_JOIN'] : [])];
      text += chance(0.45)
        ? `${space()},${space()}${item()}`
        : ` ${pick(joins)} ${item()} ${chance(0.85) ? `ON ${condition()}` : `USING (${chance(0.5) ? n() : 'id'})`}`;
    }
    return text;
  };
  const select = (): string => {
    depth++;
    const list = Array.from({ length: chance(0.8) ? 1 : 2 }, value).join(', ');
    const from = items();
    // Written after FROM, so that the select list can use its aliases.
    let text = `SELECT ${chance(0.5) ? value() : list}${space()}FROM ${from}`;
    if (chance(0.5)) text += ` WHERE ${condition()}`;
    if (chance(0.12))
      text += ` GROUP BY ${column()}, ${column()}${chance(0.3) ? ` HAVING ${condition()}` : ''}`;
    if (chance(0.2)) text += ` ORDER BY ${column()}${chance(0.5) ? ' DESC' : ''}, ${column()}`;
    if (chance(0.15)) text += ` LIMIT 5${chance(0.5) ? ' OFFSET 1' : ''}`;
    if (chance(0.1)) text += ` UNION ${chance(0.5) ? 'ALL ' : ''}SELECT 1 FROM ${items()}`;
    if (!isSqlite && depth === 1 && chance(0.07)) text += ' FOR UPDATE';
    depth--;
    return text;
  };
  const set = () => `SET ${n()} = ${value()}${chance(0.4) ? `, id = ${value()}` : ''}`;
  const update = (): string => {
    if (isMysql)
      return `UPDATE ${chance(0.2) ? 'IGNORE ' : ''}${items()} ${set()} WHERE ${condition()}`;
    const or =
      isSqlite && chance(0.4)
        ? `OR ${pick(['ROLLBACK', 'ABORT', 'FAIL', 'IGNORE', 'REPLACE'])} `
        : '';
    return `UPDATE ${or}${table()}${chance(0.3) ? ' AS u' : ''} ${set()}${chance(0.6) ? ` FROM ${items()}` : ''} WHERE ${condition()}`;
  };
  const remove = (): string => {
    if (isMysql && chance(0.6)) return `DELETE a FROM a, ${items()} WHERE ${condition()}`;
    return `DELETE FROM ${table()}${isPostgres && chance(0.6) ? ` USING ${items()}` : ''} WHERE ${condition()}`;
  };
  const insert = (): string => {
    const start = `INSERT ${isMysql && chance(0.3) ? 'IGNORE ' : ''}INTO ${table()} (id, ${n()})`;
    const upsert = isMysql
      ? ` ON DUPLICATE KEY UPDATE ${n()} = VALUES(${n()}), ${n()} = 1`
      : ' ON CONFLICT DO NOTHING';
    return `${start} ${chance(0.5) ? `VALUES (1, 2), (3, 4)` : `SELECT 1, 2 FROM ${items()} WHERE 1 = 1`}${chance(0.4) ? upsert : ''}`;
  };
  const main = pick([select, select, select, select, update, remove, insert])();
  if (!chance(0.1)) return main;
  const writes = isPostgres && chance(0.5);
  const inner = writes ? pick([update, remove, insert])() + ' RETURNING 1' : select();
  return `WITH cte AS (${inner}) ${chance(0.7) ? `SELECT 1 FROM cte, ${items()}` : main}`;
}

it('sees the table where the database sees it', async () => {
  const runner = source.createQueryRunner();
  const count = { used: 0, unused: 0, invalid: 0 };
  const missed: string[] = [];
  const refused: string[] = [];
  for (let i = 0; i < SHAPES; i++) {
    const name = pick(NAMES);
    const sql = statement(name);
    const schema: Schema = {
      dialect,
      tables: [
        {
          name,
          schema: undefined,
          columns: new Map([
            ['secret', new EncryptedColumn({ type: 'text' } as any, 'c', 'secret', undefined)],
          ]),
        },
      ],
    };
    let seen = true;
    let why = '';
    try {
      seen = compile(sql, schema).guarded;
    } catch (error: any) {
      why = error.message;
    }
    const answer: string = await runner.query(`EXPLAIN ${sql}`).then(
      () => 'ok',
      (error: any) => String(error.message),
    );
    // "no such table: x", 'relation "x" does not exist', "Table 'db.x' doesn't exist"
    const missing =
      /no such table: (?:main\.)?(\S+)|relation "(.+?)" does not exist|Table '[^.]+\.(.+?)' doesn't exist/.exec(
        answer,
      );
    if (missing && (missing[1] ?? missing[2] ?? missing[3]) === name) {
      count.used++;
      if (!seen) missed.push(`${name}: ${sql}`);
    } else if (answer === 'ok') {
      count.unused++;
      // Only PostgreSQL looks into a WITH that nothing uses.
      if (seen && !(!isPostgres && sql.startsWith('WITH')))
        refused.push(`${name}: ${sql}\n    ${why}`);
    } else count.invalid++;
  }
  await runner.release();
  console.log(
    JSON.stringify({ seed: SEED, ...count, missed: missed.length, refused: refused.length }),
  );
  const short = (list: string[]) => [...list].sort((a, b) => a.length - b.length).slice(0, 6);
  if (process.env.TFE_SHOW) console.log(short(refused).join('\n'));
  expect(short(missed)).toEqual([]);
  // A few refusals of strange SQL are fine, but not of anything common.
  expect(refused.length).toBeLessThan(count.unused * 0.02 + 1);
  // Else the generator writes nonsense, and proves nothing.
  expect(count.used).toBeGreaterThan(SHAPES * 0.05);
  expect(count.unused).toBeGreaterThan(SHAPES * 0.05);
}, 600_000);
