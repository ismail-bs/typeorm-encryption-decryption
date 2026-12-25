/** What exactly happens to a statement. No database needed. */
import { describe, expect, it } from 'vitest';
import { EncryptedColumn, type ColumnSpec } from '../src/columns';
import { KeyRing } from '../src/crypto';
import { applyPlan, compile, type Schema } from '../src/guard';
import { tokenize, type Dialect } from '../src/sql';

const ring = new KeyRing({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
const twoSearchKeys = new KeyRing({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: [Buffer.alloc(32, 8), Buffer.alloc(32, 9)],
});
const column = (name: string, searchable = true, keys = ring): EncryptedColumn => {
  const spec: ColumnSpec = { type: 'text', searchable, unique: false, ring: () => keys };
  return new EncryptedColumn(spec, `users.${name}`, name, searchable ? `${name}Hash` : undefined);
};
const schema = (dialect: Dialect, keys = ring): Schema => ({
  dialect,
  tables: [
    {
      name: 'users',
      schema: undefined,
      columns: new Map([
        ['email', column('email', true, keys)],
        ['note', column('note', false, keys)],
      ]),
    },
    { name: 'posts', schema: undefined, columns: new Map([['title', column('title')]]) },
  ],
});
/** The statement that the database gets. H stands for a hash, E for an encrypted value. */
const run = (sql: string, params: unknown[] = [], dialect: Dialect = 'postgres', keys = ring) => {
  const known = schema(dialect, keys);
  const [text, values] = applyPlan(sql, params, compile(sql, known), dialect);
  const shown = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(shown)
      : typeof value === 'string' && value.startsWith('tfe1.')
        ? value.length === 38
          ? 'H'
          : 'E'
        : value;
  return [text, ...((values ?? []).map(shown) as unknown[])];
};

describe('searches', () => {
  it.each([
    [
      'SELECT id FROM users u WHERE u.email = $1',
      ['a'],
      'SELECT id FROM users u WHERE u."emailHash" = $1',
      ['H'],
    ],
    [
      'SELECT id FROM users WHERE $1 = email',
      ['a'],
      'SELECT id FROM users WHERE "emailHash" = $1',
      ['H'],
    ],
    [
      'SELECT id FROM users WHERE "email" <> $1 AND id = $2',
      ['a', 3],
      'SELECT id FROM users WHERE "emailHash" <> $1 AND id = $2',
      ['H', 3],
    ],
    [
      'SELECT id FROM users WHERE email NOT IN ($1, $2)',
      ['a', 'b'],
      'SELECT id FROM users WHERE "emailHash" NOT IN ($1, $2)',
      ['H', 'H'],
    ],
    [
      'SELECT id FROM users WHERE email = ANY($1)',
      [['a', 'b']],
      'SELECT id FROM users WHERE "emailHash" = ANY($1)',
      [['H', 'H']],
    ],
    [
      'SELECT id FROM users WHERE email = $1 OR city = $1',
      ['a'],
      'SELECT id FROM users WHERE "emailHash" = $1 OR city = $2',
      ['H', 'a'],
    ],
    [
      'SELECT id FROM users WHERE email = $1',
      [null],
      'SELECT id FROM users WHERE "emailHash" = $1',
      [null],
    ],
    [
      'SELECT id FROM users WHERE id BETWEEN 1 AND 3 AND email = $1',
      ['a'],
      'SELECT id FROM users WHERE id BETWEEN 1 AND 3 AND "emailHash" = $1',
      ['H'],
    ],
    [
      'SELECT email FROM users WHERE note IS NULL',
      [],
      'SELECT email FROM users WHERE note IS NULL',
      [],
    ],
    [
      'SELECT id FROM other WHERE email = $1',
      ['a'],
      'SELECT id FROM other WHERE email = $1',
      ['a'],
    ],
  ])('%s', (sql, params, text, values) => {
    expect(run(sql, params as unknown[])).toEqual([text, ...values]);
  });

  it('look for the hashes of all search keys', () => {
    const both = (sql: string) => run(sql, ['a'], 'postgres', twoSearchKeys);
    expect(both('SELECT 1 FROM users WHERE email = $1')).toEqual([
      'SELECT 1 FROM users WHERE "emailHash" IN ($1, $2)',
      'H',
      'H',
    ]);
    expect(both('SELECT 1 FROM users WHERE email <> $1')[0]).toMatch(/"emailHash" NOT IN/);
    const upsert = 'INSERT INTO users (id) VALUES ($1) ON CONFLICT (email) DO NOTHING';
    expect(() => both(upsert)).toThrow(/two search keys/);
    expect(run(upsert, [1])[0]).toMatch(/ON CONFLICT \("emailHash"\)/);
  });

  it('use the quotes of the database', () => {
    expect(run('SELECT 1 FROM users WHERE email = ?', ['a'], 'mysql')[0]).toBe(
      'SELECT 1 FROM users WHERE `emailHash` = ?',
    );
    expect(run('SELECT 1 FROM [users] WHERE [email] = ?', ['a'], 'sqlite')[0]).toBe(
      'SELECT 1 FROM [users] WHERE "emailHash" = ?',
    );
  });
});

describe('refused', () => {
  const refused = (sql: string, params: unknown[] = [], dialect: Dialect = 'postgres') =>
    expect(() => run(sql, params, dialect), sql);
  it.each([
    ["SELECT 1 FROM users WHERE email = 'a'", /not with a text in the SQL/],
    ['SELECT 1 FROM users WHERE email LIKE $1', /patterns/],
    ['SELECT 1 FROM users WHERE email > $1', /ranges/],
    ['SELECT 1 FROM users WHERE email BETWEEN $1 AND $1', /ranges/],
    ['SELECT 1 FROM users WHERE 30 BETWEEN 1 AND email IS NULL', /encrypted/],
    ['SELECT 1 FROM users WHERE lower(email) = $1', /cannot calculate/],
    ['SELECT 1 FROM users WHERE note = $1', /searchable: true/],
    ['SELECT 1 FROM users WHERE email = note', /another column/],
    ['SELECT 1 FROM users WHERE (email, id) = ($1, 2)', /encrypted/],
    ['SELECT 1 FROM users WHERE email = $1 IS TRUE', /encrypted/],
    ['SELECT 1 FROM users ORDER BY email', /cannot sort/],
    ['SELECT email AS e FROM users ORDER BY e', /stands for an encrypted/],
    ['SELECT email FROM users ORDER BY 1', /position/],
    ['SELECT 1 FROM users GROUP BY email', /cannot group/],
    ['SELECT DISTINCT email FROM users', /DISTINCT/],
    ['SELECT DISTINCT id, email FROM users', /DISTINCT/],
    ['SELECT DISTINCT * FROM users', /DISTINCT/],
    ['SELECT max(email) FROM users', /cannot calculate/],
    ['SELECT u FROM users u', /whole row/],
    ['SELECT (u.*) IS NULL FROM users u', /./],
    ['SELECT * FROM (SELECT * FROM users) t', /subquery/],
    ['SELECT t.email FROM (SELECT email FROM users) t', /subquery|stands/],
    ['SELECT 1 FROM users u, posts p WHERE email = $1', /name of its table/],
    ['SELECT 1 FROM users u JOIN posts p ON p.title = u.email', /encrypted/],
    ['SELECT 1 FROM users u, posts u WHERE u.email = $1', /two different tables/],
    ['SELECT 1 FROM users UNION SELECT 2', /UNION/],
    ['WITH x AS (SELECT 1) SELECT 1 FROM users', /WITH/],
    ['SELECT id FROM posts WHERE id IN (SELECT email FROM users)', /encrypted/],
    ['SELECT 1 FROM posts p WHERE p.id IN (SELECT u.email FROM users u)', /cannot calculate/],
    ['SELECT 1 FROM users NATURAL JOIN posts', /NATURAL/],
    ['SELECT 1 FROM users u JOIN posts p USING (email)', /unexpected|brackets|name of its table/],
    ['SELECT 1 FROM users WHERE $1 = email IS NULL', /compared with a parameter/],
    ["SELECT 1 FROM users WHERE $1 = email || 'x'", /compared with a parameter/],
    ['SELECT 1 FROM users WHERE email IS NULL = true', /compared with a parameter/],
    ['SELECT t.id FROM users t WHERE t.id IN (SELECT t.id FROM cities t)', /two different tables/],
    ['INSERT INTO users VALUES ($1)', /list of columns/],
    ["INSERT INTO users (email) VALUES ('a')", /can be written/],
    ['INSERT INTO users (email) SELECT city FROM other', /can be written/],
    ['UPDATE users SET email = city', /can be written/],
    ['UPDATE users SET email = lower($1)', /can be written/],
    ['UPDATE users SET id = 1 RETURNING *', /RETURNING/],
    ['UPDATE users SET id = 1 RETURNING email', /RETURNING/],
    ['MERGE INTO users USING x ON true WHEN MATCHED THEN DELETE', /MERGE/],
    ['COPY users TO STDOUT', /COPY/],
    ['SELECT 1 FROM users WHERE id = 1 -- ', /never/],
  ])('%s', (sql, message) => {
    if (String(message) === '/never/') return void run(sql);
    refused(sql, sql.includes('$1') ? ['a'] : []).toThrow(message);
  });

  it('readable values, wrong numbers of values, and values in the wrong place', () => {
    refused('UPDATE users SET email = $1', ['a']).toThrow(/readable value would be written/);
    refused('SELECT 1 FROM users WHERE email = $1', []).toThrow(/got 0 values/);
    refused('SELECT 1 FROM users WHERE email = $1', ['a', 'b']).toThrow(/got 2 values/);
    refused("SELECT 1 FROM users WHERE city = '?' AND email = ?", ['a', 'b'], 'mysql').toThrow(
      /got 2/,
    );
    const other = column('other').to('a');
    refused('SELECT 1 FROM users WHERE email = $1', [other]).toThrow(/something else/);
    refused('SELECT 1 FROM users WHERE city = $1', [other]).toThrow(/something else/);
    refused('SELECT 1 FROM cities WHERE city = $1', [other]).toThrow(/something else/);
    refused('SELECT 1 FROM users WHERE email = $1', { email: 'a' } as any).toThrow(/as a list/);
  });

  it('differences between databases', () => {
    refused('SELECT 1 FROM users WHERE "email" = ?', ['a'], 'mysql').toThrow(/backticks/);
    refused('SELECT 1 FROM users /*! WHERE email = 1 */', [], 'mysql').toThrow(
      /comment that is run/,
    );
    refused('SELECT 1 FROM users /* ? */', [], 'mysql').toThrow(/"\?" in a comment/);
    refused("SELECT 1 FROM 'users'", [], 'sqlite').toThrow(/text used as a name/);
    refused('SELECT 1 FROM users WHERE email = ?1', ['a'], 'sqlite').toThrow(/numbered/);
    refused('SELECT 1 FROM users WHERE email = :a', ['a'], 'sqlite').toThrow(/named/);
    refused('SELECT 1 FROM users WHERE email == $1', ['a']).toThrow(/encrypted/);
    refused('SELECT 1 FROM . users WHERE email = ?', ['a'], 'mysql').toThrow(/unexpected place/);
    refused(`SELECT 1 FROM users WHERE U&"email" = $1`, ['a']).toThrow(/U&/);
    refused(`DO $$ BEGIN UPDATE users SET id = 1; END $$`).toThrow(/program in a text/);
  });

  it('text that cannot be read', () => {
    for (const sql of [
      "SELECT 'users",
      'SELECT "users',
      'SELECT 1 /* users',
      'SELECT $a$ users',
      'SELECT (1 FROM users',
      'SELECT 1) FROM users',
    ]) {
      refused(sql).toThrow(/cannot be checked/);
    }
    refused('SELECT [users', [], 'sqlite').toThrow(/cannot be checked/);
  });
});

describe('tokens', () => {
  const texts = (sql: string, dialect: Dialect = 'postgres') =>
    tokenize(sql, dialect).map(({ kind, text }) => (kind === 'string' ? `'${text}'` : text));
  it('are read like the database does', () => {
    expect(texts(`a 'b''c' "d""e" -- f\n g`)).toEqual(['a', "'b'c'", 'd"e', 'g']);
    expect(texts('a /* b /* c */ d */ e')).toEqual(['a', 'e']);
    expect(texts('a /* b /* c */ e', 'sqlite')).toEqual(['a', 'e']);
    expect(texts(`E'a\\'b' x`)).toEqual(['e', "'a'b'", 'x']);
    expect(texts(`'a\\' x`)).toEqual(["'a\\'", 'x']);
    expect(texts(`'a\\' x'`, 'mysql')).toEqual(["'a' x'"]);
    expect(texts('$x$ a $$ b $x$')).toEqual(["' a $$ b '"]);
    expect(texts('1--1', 'mysql')).toEqual(['', '-', '-', '']);
    expect(texts('a # b\n c', 'mysql')).toEqual(['a', 'c']);
    expect(texts('2fa 0x1f 1e5', 'mysql')).toEqual(['2fa', '', '']);
    expect(texts('a<=b::text')).toEqual(['a', '<=', 'b', '::', 'text']);
  });
});

/** For tables with ordinary names, and with names that are also words of SQL. */
describe('where a name is a table', () => {
  const known = (dialect: Dialect, name: string): Schema => ({
    dialect,
    tables: [{ name, schema: undefined, columns: new Map([['email', column('email')]]) }],
  });
  const isGuarded = (sql: string, dialect: Dialect, name: string): boolean => {
    try {
      return compile(sql, known(dialect, name)).guarded;
    } catch {
      return true;
    }
  };
  const quote = (name: string, dialect: Dialect) =>
    dialect === 'mysql' ? `\`${name}\`` : `"${name}"`;
  const reads: [string, ...Dialect[]][] = [
    ['SELECT email FROM T'],
    ['SELECT x.email FROM T x'],
    ['SELECT email FROM T AS x'],
    ['SELECT 1 FROM a, T'],
    ['SELECT 1 FROM a x, T y'],
    ['SELECT 1 FROM a JOIN T ON true'],
    ['SELECT 1 FROM a LEFT JOIN T x ON true'],
    ['SELECT 1 FROM a NATURAL JOIN T'],
    ['SELECT 1 FROM (T)'],
    ['SELECT 1 FROM (a JOIN T ON true)'],
    ['SELECT 1 FROM (a, T)'],
    ['SELECT 1 FROM ((T))'],
    ['SELECT 1 FROM a WHERE id IN (SELECT id FROM T)'],
    ['SELECT (SELECT email FROM T) FROM a'],
    ['SELECT 1 FROM a WHERE EXISTS (SELECT 1 FROM T)'],
    ['SELECT id FROM a UNION SELECT email FROM T'],
    ['WITH x AS (SELECT * FROM T) SELECT * FROM x'],
    ['WITH x AS (DELETE FROM T RETURNING *) SELECT * FROM x', 'postgres'],
    ['WITH x AS (UPDATE T SET email = 1 RETURNING *) SELECT * FROM x', 'postgres'],
    ['WITH x AS (INSERT INTO T (email) VALUES (1) RETURNING *) SELECT * FROM x', 'postgres'],
    ['SELECT 1 FROM main.T'],
    ['SELECT 1 FROM main . T'],
    ['SELECT 1 FROM ONLY T', 'postgres'],
    ['SELECT 1 FROM ONLY (T)', 'postgres'],
    ['SELECT 1 FROM a, LATERAL (SELECT * FROM T) x', 'postgres', 'mysql'],
    ['SELECT 1 FROM a STRAIGHT_JOIN T', 'mysql'],
    ['SELECT 1 FROM { OJ T LEFT JOIN a ON true }', 'mysql'],
    ['SELECT 1 FROM a WHERE id IN T', 'sqlite'],
    ['SELECT 1 FROM a IGNORE INDEX (i), T', 'mysql'],
    ['SELECT EXTRACT(YEAR FROM (SELECT email FROM T))', 'postgres', 'mysql'],
    ['TABLE T', 'postgres', 'mysql'],
    ['INSERT INTO T (email) VALUES (1)'],
    ['INSERT INTO a SELECT email FROM T'],
    ['INSERT INTO a TABLE T', 'postgres', 'mysql'],
    ['INSERT T (email) VALUES (1)', 'mysql'],
    ['INSERT IGNORE T (email) VALUES (1)', 'mysql'],
    ['INSERT IGNORE INTO T (email) VALUES (1)', 'mysql'],
    ['INSERT OR REPLACE INTO T (email) VALUES (1)', 'sqlite'],
    ['REPLACE T (email) VALUES (1)', 'mysql'],
    ['REPLACE INTO T (email) VALUES (1)', 'mysql', 'sqlite'],
    ['UPDATE T SET email = 1'],
    ['UPDATE ONLY T SET email = 1', 'postgres'],
    ['UPDATE LOW_PRIORITY T SET email = 1', 'mysql'],
    ['UPDATE OR IGNORE T SET email = 1', 'sqlite'],
    ['UPDATE a, T SET email = 1', 'mysql'],
    ['UPDATE a JOIN T ON true SET email = 1', 'mysql'],
    ['UPDATE a SET b = email FROM T', 'postgres', 'sqlite'],
    ['UPDATE a SET b = 1 FROM c, T', 'postgres', 'sqlite'],
    ['DELETE FROM T WHERE email = 1'],
    ['DELETE FROM a USING T', 'postgres'],
    ['DELETE FROM a USING c, T', 'postgres'],
    ['DELETE FROM a USING a JOIN T ON true', 'postgres', 'mysql'],
    ['DELETE FROM a USING (T JOIN c ON true)', 'postgres', 'mysql'],
    ['DELETE FROM a USING (a, T)', 'mysql'],
    ['UPDATE (a, T) SET email = 1', 'mysql'],
    ['SELECT 1 FROM a JOIN (c, T) ON true', 'mysql'],
    ['SELECT 1 FROM a USE INDEX (i) JOIN (T) ON true', 'mysql'],
    ['DELETE T FROM T JOIN a ON true', 'mysql'],
    ['DELETE a FROM a, T', 'mysql'],
    ['MERGE INTO T USING a ON true WHEN MATCHED THEN DELETE', 'postgres'],
    ['MERGE INTO a USING T ON true WHEN MATCHED THEN DELETE', 'postgres'],
    ['MERGE T USING a ON true WHEN MATCHED THEN DELETE', 'postgres'],
    ['COPY T TO STDOUT', 'postgres'],
    ['COPY T (email) FROM STDIN', 'postgres'],
    ['COPY (SELECT * FROM T) TO STDOUT', 'postgres'],
    ['HANDLER T OPEN', 'mysql'],
    ['LOAD DATA INFILE 1 INTO TABLE T', 'mysql'],
    ['EXPLAIN SELECT email FROM T'],
    ['PREPARE x AS SELECT email FROM T', 'postgres'],
    ['CREATE VIEW x AS SELECT email FROM T'],
    ['CREATE TABLE x AS TABLE T', 'postgres'],
    ['CREATE TRIGGER x AFTER INSERT ON T BEGIN SELECT 1; END', 'sqlite'],
    ['SELECT 1 /*+ x */ FROM T', 'mysql'],
  ];
  const cases = reads.flatMap(([sql, ...only]) =>
    (only.length > 0 ? only : (['postgres', 'mysql', 'sqlite'] as Dialect[])).map(
      (dialect) => [dialect, sql] as const,
    ),
  );
  // Schema changes are read, but have no values to replace: only those that are refused count.
  it.each(cases)('%s: %s', (dialect, sql) => {
    for (const name of ['people', 'user', 'order', 'select', 'from', 'set', 'type', 'name', 'on']) {
      const text = sql.replace(/\bT\b/g, quote(name, dialect));
      expect(isGuarded(text, dialect, name), text).toBe(true);
    }
    for (const name of ['people', 'user', 'type', 'name', 'status', 'account']) {
      const text = sql.replace(/\bT\b/g, name);
      expect(isGuarded(text, dialect, name), text).toBe(true);
    }
  });

  it.each([
    ['SELECT N FROM a', 'postgres'],
    ['SELECT a.N AS N FROM a ORDER BY a.N, N', 'postgres'],
    ['SELECT 1 FROM a WHERE N = 1 AND N IS NOT NULL', 'mysql'],
    ['SELECT 1 FROM a N WHERE N.id = 1', 'sqlite'],
    ['SELECT 1 FROM a AS N', 'postgres'],
    ['SELECT 1 FROM a JOIN b USING (N)', 'postgres'],
    ['SELECT 1 FROM a WHERE x IS DISTINCT FROM N', 'postgres'],
    ['SELECT EXTRACT(YEAR FROM N) FROM a', 'postgres'],
    ['INSERT INTO a (N, b) VALUES (1, 2) ON DUPLICATE KEY UPDATE N = VALUES(N)', 'mysql'],
    ['INSERT INTO a (N) VALUES (1) ON CONFLICT (N) DO UPDATE SET N = EXCLUDED.N', 'postgres'],
    ['UPDATE a SET N = 1, b = N WHERE N = 2', 'mysql'],
    ['DELETE FROM a WHERE N = 1', 'sqlite'],
    ['CREATE TABLE a (id int, N varchar(10))', 'sqlite'],
    ['CREATE INDEX x ON a (N)', 'postgres'],
  ] as [string, Dialect][])('not in: %s', (sql, dialect) => {
    for (const name of ['people', 'user', 'order', 'set', 'type', 'status']) {
      const text = sql.replace(/\bN\b/g, quote(name, dialect));
      expect(compile(text, known(dialect, name)).guarded, name).toBe(false);
    }
  });
});
