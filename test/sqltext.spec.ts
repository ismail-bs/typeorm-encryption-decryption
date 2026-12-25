/**
 * Random SQL text on tables with encrypted columns, also in forms that nobody
 * would write. What the guard lets through must give the same as on ordinary
 * columns. That it refuses much is fine here.
 *
 * TFE_SEED and TFE_SHAPES choose other and longer runs.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { KeyRing } from '../src/crypto';
import { decodeValue } from '../src/codec';
import { closeAll, isMysql, isPostgres, isSqlite } from './support/connect';
import {
  attempt,
  clear,
  dump,
  findLeak,
  isRefusal,
  makeTwins,
  normalize,
  randomSource,
  twinKeys,
  type Twin,
} from './support/twins';

const seed = Number(process.env.TFE_SEED ?? 1);
const count = Number(process.env.TFE_SHAPES ?? 4000);
const { int, chance, pick, list } = randomSource(seed);
const quote = isMysql ? '`' : '"';

let plain: Twin;
let encrypted: Twin;
beforeAll(async () => {
  ({ plain, encrypted } = await makeTwins());
});
afterAll(closeAll);

const DATA = {
  users: [
    { id: 1, email: 'Zx', nick: 'Zy', salary: 5, city: 'p', age: 30, profile: { phone: 'Zx' } },
    { id: 2, email: 'Zy', nick: null, salary: null, city: 'q', age: 1 },
    { id: 3, email: 'Zx', nick: 'Zx', salary: 7, city: null, age: 2, profile: { phone: 'Z1' } },
    { id: 4, email: null, nick: 'Zy', salary: 5, city: 'p', age: 0 },
    { id: 5, email: 'zxZ', nick: null, salary: 0, city: 'Zy', age: 30 },
  ],
  posts: [
    // Ordinary texts that are equal to encrypted ones: a comparison of both must not work halfway.
    { id: 1, title: 'Zx', email: 'Zx', stars: 1, user: { id: 1 } },
    { id: 2, title: 'Zy', email: 'q', stars: 2, user: { id: 2 } },
    { id: 3, title: null, email: null, stars: 3, user: { id: 1 } },
    { id: 4, title: 'Zx', email: 'p', stars: 0, user: null },
  ],
};
async function fill(): Promise<void> {
  for (const twin of [plain, encrypted]) {
    await clear(twin);
    await twin.repo('User').insert(structuredClone(DATA.users));
    await twin.repo('Post').insert(structuredClone(DATA.posts));
  }
}

/** SQL with "?" for each parameter. */
type Sql = [string, unknown[]];
const join = (parts: Sql[], between = ' '): Sql => [
  parts.map(([sql]) => sql).join(between),
  parts.flatMap(([, params]) => params),
];
const raw = (sql: string): Sql => [sql, []];

const secretValue = (): unknown => pick(['Zx', 'Zy', 'zxZ', 'Z1', 'Zn']);
const SECRETS = { users: ['email', 'nick_name', 'profilePhone'], posts: ['title'] } as const;
type Table = keyof typeof SECRETS;

const name = (alias: string, column: string): Sql => {
  const written = /[A-Z]/.test(column) || chance(0.3) ? `${quote}${column}${quote}` : column;
  const owner = chance(0.2) ? `${quote}${alias}${quote}` : alias;
  return raw(alias && chance(0.85) ? `${owner}.${written}` : written);
};

function atom(alias: string, table: Table): Sql {
  const column = name(alias, pick(SECRETS[table]));
  const other = name(alias, pick(SECRETS[table]));
  const number = name(alias, table === 'users' ? 'age' : 'stars');
  const text = name(alias, table === 'users' ? 'city' : 'email');
  const value = (): Sql => ['?', [secretValue()]];
  const c = (before: string, after: string, ...rest: Sql[]): Sql =>
    join([raw(before), column, raw(after), ...rest]);
  const forms: (() => Sql)[] = [
    // Right on encrypted columns
    ...list(14, () => () => c('', '=', value())),
    ...list(4, () => () => c('', 'IN (', join([value(), value()], ','), raw(')'))),
    ...list(4, () => () => c('', 'IS NOT NULL')),
    () => c('', pick(['<>', '!=']), value()),
    () => c('', 'IN (', join([value(), value()], ','), raw(')')),
    () => c('', 'NOT IN (', value(), raw(')')),
    () => c('', 'IS NULL'),
    () => c('', 'IS NOT NULL'),
    () => c('NOT', '=', value()),
    () => join([value(), raw('='), column]),
    () => join([value(), raw('='), column, raw(pick(["|| ''", 'IS NULL', "LIKE 'Z%'", 'IN (1)']))]),
    // Ordinary columns
    () => join([number, raw(pick(['=', '>', '<', '<>'])), raw(String(int(4)))]),
    () => join([number, raw('BETWEEN'), raw('1'), raw('AND'), raw('30')]),
    () => join([number, raw('BETWEEN'), raw('0'), raw('AND'), number, raw('+ 1')]),
    () => join([text, raw('='), ['?', [pick(['p', 'q'])]]]),
    () => join([text, raw('IS NULL')]),
    () => join([text, raw("LIKE 'p%'")]),
    // Mostly wrong on encrypted columns
    () => c('', "= 'Zx'"),
    () => c('', pick(['>', '<', '>=', '<=']), value()),
    () => c('', pick(['LIKE', 'NOT LIKE']), ['?', ['Z%']]),
    () => c('', 'BETWEEN', value(), raw('AND'), value()),
    () => join([number, raw('BETWEEN 1 AND'), column, raw('IS NULL')]),
    () => join([value(), raw('BETWEEN'), column, raw('AND'), other]),
    () => c('', '=', other),
    () => c('', '=', text),
    () => c('LOWER(', ') =', ['?', ['zx']]),
    () => c('COALESCE(', ", 'Zx') =", value()),
    () => c('', '=', value(), raw(pick(['IS NULL', 'IS NOT NULL', '= true', 'IS TRUE']))),
    () => c('', pick(['IS NULL', 'IS NOT NULL']), raw(pick(['= true', '= false', 'IS TRUE']))),
    () => c('(', ') =', value()),
    () => c('', '= (', value(), raw(')')),
    () => c('(', ', 1) = (', value(), raw(', 1)')),
    () => c('CASE WHEN', '=', value(), raw('THEN 1 ELSE 0 END = 1')),
    () => c('CASE', 'WHEN', value(), raw('THEN 1 ELSE 0 END = 1')),
    () => c(isMysql ? 'CONCAT(' : '(', isMysql ? ", '') =" : "|| '') =", value()),
    () => c('', '=', value(), raw(isMysql ? 'COLLATE utf8mb4_bin' : 'COLLATE "C"')),
    () => c('', '= LOWER(', value(), raw(')')),
    () => c('', 'IN (', value(), raw(','), other, raw(')')),
    () => c('', "IN ('Zx')"),
    () => c('', '=', value(), raw('OR 1 = 1')),
    () => c('', isMysql ? '<=>' : 'IS NOT DISTINCT FROM', value()),
    () => c('LENGTH(', ') = 2'),
    () => c('', '= ALL (', value(), raw(')')),
    () => join([number, raw('= 1 AND'), column]),
    () => c('', '=', value(), raw('='), value()),
    () => c('/* a */', '/* = */ = /* b */', value()),
    () => c('', "= -- '\n", value()),
  ];
  return pick(forms)();
}

function condition(alias: string, table: Table, depth = 0): Sql {
  const roll = int(100);
  if (depth > 2 || roll < 55) return atom(alias, table);
  if (roll < 78) {
    return join([
      condition(alias, table, depth + 1),
      raw(pick(['AND', 'AND', 'OR', 'and'])),
      condition(alias, table, depth + 1),
    ]);
  }
  if (roll < 88) return join([raw('('), condition(alias, table, depth + 1), raw(')')]);
  if (roll < 92) return join([raw('NOT ('), condition(alias, table, depth + 1), raw(')')]);
  const inner = chance(0.5) ? 'users' : 'posts';
  const key = inner === 'users' ? 'id' : `${quote}userId${quote}`;
  // Also the alias of the outer statement, which then hides it
  const s = chance(0.75) || !alias ? 's' : alias;
  const from = `FROM ${inner} ${s} WHERE`;
  if (roll < 96) {
    const link = `${s}.${key} = ${alias || table}.id AND`;
    return join([raw(`EXISTS (SELECT 1 ${from} ${link}`), condition(s, inner, 3), raw(')')]);
  }
  const isSecret = chance(0.4);
  const selected = `${s}.${isSecret ? SECRETS[inner][0] : key}`;
  const compared = isSecret
    ? name(alias, pick([SECRETS[table][0], table === 'users' ? 'city' : 'email']))
    : raw(alias ? `${alias}.id` : 'id');
  return join([compared, raw(`IN (SELECT ${selected} ${from}`), condition(s, inner, 3), raw(')')]);
}

const totalItem = (alias: string, table: Table): string => {
  const secret = name(alias, pick(SECRETS[table]))[0];
  return pick([
    ...['COUNT(*) AS n', `COUNT(${secret}) AS n`, `COUNT(DISTINCT ${secret}) AS n`],
    ...['MAX(id) AS m', `MAX(${secret}) AS m`],
  ]);
};
const selectItem = (alias: string, table: Table): string => {
  const secret = name(alias, pick(SECRETS[table]))[0];
  const id = `${alias ? `${alias}.` : ''}id`;
  return pick([
    ...['1 AS one', id, id, id, secret, secret, `${secret} AS found`, `${secret} found`, '*'],
    ...[`LENGTH(${secret}) AS len`, `UPPER(${secret}) AS up`],
    ...[`(${secret}) AS found`, `${secret} IS NULL AS empty`, `COALESCE(${secret}, 'Zn') AS c`],
    ...[`CASE WHEN ${secret} IS NULL THEN 1 ELSE 0 END AS c`, `DISTINCT ${secret}`],
    `(SELECT x.email FROM users x WHERE x.id = 1) AS sub`,
  ]);
};

function statement(): Sql {
  const table = pick(['users', 'users', 'posts'] as const);
  const alias = pick(['', 't', 't', table]);
  const from = alias && alias !== table ? `${table} ${pick(['', 'AS '])}${alias}` : table;
  const roll = int(100);
  if (roll < 60) {
    const isTotal = chance(0.2);
    const item = isTotal ? totalItem : selectItem;
    const distinct = !isTotal && chance(0.1) ? `DISTINCT ${pick(['stars', 'city'])}, ` : '';
    const items = distinct + list(1 + int(2), () => item(alias, table)).join(', ');
    const secret = name(alias, SECRETS[table][0])[0];
    const end = isTotal
      ? ''
      : pick([
          ...[
            '',
            '',
            '',
            '',
            '',
            '',
            'ORDER BY 1, id',
            'ORDER BY 2, id',
            `ORDER BY ${secret}, id`,
            `GROUP BY ${secret}`,
            'LIMIT 100',
          ],
          ...['ORDER BY found, id', `GROUP BY ${secret} HAVING COUNT(*) > 1`, 'ORDER BY id'],
        ]);
    return join([raw(`SELECT ${items} FROM ${from} WHERE`), condition(alias, table), raw(end)]);
  }
  if (roll < 75) {
    if (chance(0.3)) {
      const other = pick(['NATURAL JOIN posts p', 'JOIN posts p USING (email)', ', posts p']);
      return join([raw(`SELECT p.title FROM users t ${other} WHERE`), condition('t', 'users')]);
    }
    const on = condition('p', 'posts', 2);
    return join([
      raw(
        `SELECT t.id AS a, p.id AS b FROM users t ${pick(['LEFT ', 'INNER ', ''])}JOIN posts p ON`,
      ),
      raw(`p.${quote}userId${quote} = t.id AND`),
      on,
      raw('WHERE'),
      pick([() => condition('t', 'users'), () => condition('p', 'posts')])(),
    ]);
  }
  if (roll < 77) {
    const word = pick(['UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT']);
    const part = (table: Table): Sql =>
      join([raw(`SELECT ${pick(['id', 'email'])} FROM ${table} WHERE`), condition('', table, 2)]);
    return join([part('users'), raw(word), part(pick(['users', 'posts']))]);
  }
  if (roll < 84) {
    return join([
      raw(
        `SELECT ${pick(['z.id', 'z.email', 'COUNT(*) AS n'])} FROM (SELECT ${pick(['*', 'id, email', 'id, email AS mail'])} FROM users t WHERE`,
      ),
      condition('t', 'users', 2),
      raw(`) z WHERE ${pick(['1 = 1', 'z.id > 1', 'z.email IS NOT NULL', 'z.email = ?'])}`),
    ]);
  }
  if (roll < 88) {
    const value = (): Sql => pick([['?', ['Zq']], raw("'Zq'"), raw('NULL'), raw("LOWER('ZQ')")]);
    const columns = pick(['id, title, stars', 'title, id, stars', 'id, stars']);
    const row = (id: number): Sql =>
      join([raw('('), join(columns.split(', ').map((c) => (c === 'title' ? value() : raw(String(id)))), ','), raw(')')]); // prettier-ignore
    const rows = pick([
      () =>
        join([
          raw('VALUES'),
          join(
            list(1 + int(2), (): Sql => row(10 + int(90))),
            ',',
          ),
        ]),
      () => join([raw(`SELECT ${columns.replace('title', 'email')} FROM posts WHERE id = 99`)]),
      () => raw(`SELECT ${columns.replace('id', 'id + 50')} FROM posts`),
    ])();
    return join([raw(`INSERT INTO posts (${columns})`), rows]);
  }
  const own = pick(['', table]);
  if (roll < 95) {
    const [set, params] = pick<() => Sql>([
      () => raw("city = 'x'"),
      () => raw('age = age + 1'),
      () => raw('email = nick_name'),
      () => ['email = ?', ['Zq']],
      () => raw('email = NULL'),
      () => raw("email = 'Zq'"),
      () => raw('city = email'),
      () => raw('age = 3, nick_name = NULL'),
    ])();
    return join([[`UPDATE users SET ${set} WHERE`, params], condition(own && 'users', 'users')]);
  }
  return join([raw(`DELETE FROM ${table} WHERE`), condition(own, table)]);
}

/** Damages a statement a little, to find where the guard and the database read it differently. */
function damage([sql, params]: Sql): Sql {
  const words = sql.split(/(\s+)/);
  for (let i = 0; i < 1 + int(2); i++) {
    const at = int(words.length);
    const extra = [
      '(',
      ')',
      'NOT',
      'AND',
      'OR',
      "'",
      '"',
      '`',
      '--',
      '/*',
      '*/',
      '=',
      ',',
      '.',
      'IS NULL',
    ];
    const roll = int(4);
    if (roll === 0) words.splice(at, 1);
    if (roll === 1) words.splice(at, 0, ` ${pick(extra)} `);
    if (roll === 2) words[at] = words[int(words.length)];
    if (roll === 3) words.splice(at, 1, ` ${pick(extra)} `);
  }
  return [words.join(''), params];
}

/** "$1" for PostgreSQL. Wrong inside texts, which only makes the statement stranger. */
function finish([sql, params]: Sql): Sql {
  let used = 0;
  const text = sql.replace(/\?/g, () => {
    used += 1;
    return isPostgres ? `$${used}` : '?';
  });
  const filled = list(used, () => secretValue());
  params.slice(0, used).forEach((value, i) => (filled[i] = value));
  return [text, filled];
}

const ring = new KeyRing(twinKeys);
/** Stored values in raw results become readable, so that they can be compared. */
const decrypt = (value: any): any => {
  if (Array.isArray(value)) return value.map(decrypt);
  if (typeof value === 'string' && value.startsWith('tfe1.')) {
    for (const [context, type] of [
      ['users.email', 'text'],
      ['users.nick_name', 'text'],
      ['users.profilePhone', 'text'],
      ['users.salary', 'number'],
      ['posts.title', 'text'],
    ] as const) {
      try {
        return decodeValue(type, ring.open(context, value), context);
      } catch {
        // the next one
      }
    }
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !/hash$/i.test(key)) // SELECT * also has the hash columns
        .map(([key, item]) => [key, decrypt(item)]),
    );
  }
  return value;
};

it(`gives the same results as ordinary columns (seed ${seed}, ${count} statements)`, async () => {
  const totals = { same: 0, refused: 0, bothFailed: 0, onlyDatabaseFailed: 0 };
  await fill();
  for (let i = 0; i < count; i++) {
    const isDamaged = chance(0.25);
    const [sql, params] = finish(isDamaged ? damage(statement()) : statement());
    const isRead = /^\s*select/i.test(sql);
    const run = async (twin: Twin): Promise<unknown> => {
      const result = await twin.source.query(sql, structuredClone(params));
      if (!isRead) return undefined;
      // As one text, the order of the rows counts. Every ORDER BY here ends with the id.
      const isOrdered = !isDamaged && /ORDER BY/.test(sql);
      return isOrdered ? JSON.stringify(decrypt(result)) : decrypt(result);
    };
    const label = `statement ${i}: ${sql} ${JSON.stringify(params)}`;
    encrypted.wire.length = 0;
    const right = await attempt(encrypted, run);
    if (right.error) {
      if (isRefusal(right.error)) totals.refused++;
      else if ((await attempt(plain, run)).error) totals.bothFailed++;
      else {
        // Let through, and the database says no: a gap, but a loud one.
        totals.onlyDatabaseFailed++;
        if (process.env.TFE_SHAPES) console.log('only the database refused', label);
        if (!isRead) await fill();
      }
      continue;
    }
    // Texts that the statement itself contains are not our leak, and a damaged
    // statement can compare the value with an ordinary column.
    if (!sql.includes('Z') && !isDamaged) {
      expect(findLeak(encrypted.wire), label).toBeUndefined();
    }
    const left = await attempt(plain, run);
    if (left.error) throw new Error(label, { cause: left.error });
    expect(right.value, label).toBe(left.value);
    if (!isRead) {
      expect(await dump(encrypted), label).toBe(await dump(plain));
      await fill();
    }
    totals.same++;
  }
  if (process.env.TFE_SHAPES) console.log(JSON.stringify({ seed, ...totals }));
  expect(totals.same).toBeGreaterThan(count * 0.1);
}, 3_600_000);

void [isSqlite, normalize];
