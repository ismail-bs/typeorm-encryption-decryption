# Queries on encrypted columns

A query made with repositories, `EntityManager`, find options or a query builder either
gives the same result as it would on an ordinary column, or stops with
`UnsupportedQueryError` before the statement is sent to the database. This page lists both. Every
row is covered by tests that run the same query on an encrypted and on an
ordinary table and compare the results, on TypeORM 0.3 and 1.x and on every
supported kind of database.

"Searchable" means a column with `{ searchable: true }` or `{ unique: true }`,
and a `searchKey`.

## What works

### On every encrypted column

| What                                                  | Example                                                |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Reading entities, or some of their columns            | `users.find({ select: { id: true, ssn: true } })`      |
| `save`, `insert`, `update`, and the builders for them | `users.update({ id }, { ssn })`                        |
| Setting it to null                                    | `users.update({ id }, { ssn: null })`                  |
| `IsNull()`, `Not(IsNull())`                           | `users.findBy({ ssn: IsNull() })`                      |
| `COUNT(column)`                                       | `builder.select('COUNT(u.ssn)', 'n')`                  |
| Relations, joins, `skip` and `take`                   | `users.find({ relations: { posts: true }, take: 10 })` |
| Sorting and grouping by **other** columns             | `users.find({ order: { id: 'ASC' } })`                 |
| Transactions, soft delete and restore                 | `dataSource.transaction(…)`                            |

### Only on searchable columns

| What                                                                   | Example                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------- |
| A value, `Equal`, `Not`                                                | `users.findOneBy({ email })`                   |
| `In`, `Not(In(…))`, `Or`, `And`; `Any` on PostgreSQL                   | `users.findBy({ email: In(emails) })`          |
| Lists of conditions, and conditions over relations                     | `users.find({ where: { posts: { title } } })`  |
| `Raw` with a parameter and `=`, `<>` or `IN`                           | ``Raw((column) => `${column} = :e`, { e })``   |
| Builder conditions as text, with `=`, `<>`, `!=`, `IN` and a parameter | `builder.where('u.email = :email', { email })` |
| `Brackets`, conditions in `ON`, subqueries that return other columns   | `leftJoin('u.posts', 'p', 'p.title = :title')` |
| `update`, `delete`, `softDelete`, `restore`, `count`, `exists`         | `users.delete({ email })`                      |
| `upsert` and `orUpdate`, with a unique column                          | `users.upsert({ email, name }, ['email'])`     |

`Not` and `Not(In(…))` leave out rows with `null`, as always in SQL.

## What is refused, and what to do instead

| Query on an encrypted column                                                                                               | Instead                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `Like`, `ILike`, regular expressions, full-text search                                                                     | Search for the whole value. Or store the part you search by in its own encrypted searchable column. |
| `MoreThan`, `LessThan`, `Between`                                                                                          | Store a coarser value in an ordinary column if you can accept it, such as the year of birth.        |
| `order`, `minimum()`, `maximum()`                                                                                          | Sort by another column, or in your application after reading.                                       |
| `groupBy`, `distinct`                                                                                                      | Group in your application, or by another column.                                                    |
| `sum()`, `average()`, `increment()`                                                                                        | Read, calculate, and `save()`.                                                                      |
| Functions, such as `LOWER(u.email)`                                                                                        | The `normalize` option.                                                                             |
| The hash column in anything but `=`, `<>`, `IN`, sorting and lists                                                         | Search in the column itself: `where('u.email = :email', { email })`.                                |
| Comparing it with another column                                                                                           | Join on an id.                                                                                      |
| A column without `searchable` in a condition                                                                               | Add `searchable: true`, then run `reencrypt()`.                                                     |
| A value in the SQL: `where("u.email = 'ada'")`                                                                             | A parameter: `where('u.email = :email', { email })`.                                                |
| A subquery that returns it: `x IN (SELECT u.email …)`                                                                      | A subquery of ids.                                                                                  |
| A function as the new value: `set({ email: () => '…' })`                                                                   | A value.                                                                                            |
| `returning(['email'])`                                                                                                     | Read the row after writing.                                                                         |
| `upsert(…, { skipUpdateIfNoValuesChanged: true })`                                                                         | Leave the option out: the stored text always changes.                                               |
| `upsert`, `orUpdate` and `orIgnore` while two search keys are in use                                                       | Finish [changing the search key](../README.md#change-the-search-key).                               |
| `UNION`, `WITH`, `INSERT … SELECT`, views and triggers on the table                                                        | Two queries, or a query builder without them.                                                       |
| `ORDER BY 2`, a position                                                                                                   | The name of the column.                                                                             |
| Selecting the hash column in a subquery                                                                                    | Compare it in the subquery, or select an id.                                                        |
| One `In([…])` object for an encrypted column and then an ordinary one                                                      | A new one for each query. TypeORM changes the object.                                               |
| A whole entity in an operator or parameter: `{ author: Equal(user) }`, also if only a relation of it has encrypted columns | Its id: `{ author: { id: user.id } }`. TypeORM would send every value of the entity.                |
| A loaded entity as a condition, `posts.findBy({ user })`, if one of its encrypted columns is not searchable                | Its id: `{ user: { id: user.id } }`. TypeORM compares every column of the entity.                   |
| An optional filter in SQL: `(:email IS NULL OR u.email = :email)`                                                          | Decide in your code, see [below](#optional-filters).                                                |
| MySQL, MariaDB: `orIgnore()` without a value for a required column                                                         | Give it a value, or make it `nullable`. The database would store an empty text.                     |

With SQLite, TypeORM writes numbers, booleans and dates of text conditions into the SQL
itself, so `where('u.age = :age', { age: 20 })` is refused there. Use
`where({ age: 20 })`.

## Optional filters

`(:email IS NULL OR u.email = :email)` uses one parameter in two ways. The
search needs only the hash, but `IS NULL` would need the readable value, so the
query is refused, also when the value is null. Add the condition only if there
is a value:

```ts
const query = users.createQueryBuilder('u');
if (email) query.andWhere('u.email = :email', { email });
```

Or give the test a parameter of its own that says nothing about the value:
`(:all = 'yes' OR u.email = :email)`.

## SQL that you write as text

The text in `where('…')`, `Raw()` and `dataSource.query()` goes through the
same check:

```ts
// Refused, nothing is sent.
await dataSource
  .query('SELECT id FROM users WHERE lower(email) = $1', [email])
  .catch(console.error);

// Works. The hash is sent, not the value.
await dataSource.query('SELECT id FROM users WHERE email = $1', [email]);
```

The package **does not promise anything about SQL text**. It refuses what it does
not know, but SQL has many forms, and it cannot see everything:

- A readable value that you write into the text itself is sent if nothing else is
  wrong with the statement. Always use parameters.
- A table behind a view or a function that you made in the database is not
  recognized.
- A name that is not a column, such as `u.emial`, is an error of the database. It has
  received the parameter then.
- A plain object is recognized as an entity only in a query builder, and only with its
  id. `dataSource.query(sql, [user])` with a copy such as `{ ...user }` sends it.
- A parameter that you use for an encrypted column **and** for an ordinary one, such as
  `u.name = :q OR u.email = :q`, is sent readable for the ordinary one.
- An object as a parameter is refused if it looks like an entity with encrypted columns,
  even if you mean JSON: `where('l.payload @> :p', { p: { id: 1, email } })`. Pass
  `JSON.stringify(…)`. In find options, a condition on a JSON column can have any object.
- A `WITH` that has the name of an encrypted table is refused too: use another name.
- `query()` and `getRawMany()` return the stored, encrypted text.

A statement that names no table with encrypted columns is sent exactly as it is.

## Tables made from other tables

A value is bound to the table and column it was written to. A copy made in the
database, such as `INSERT … SELECT` into another table, cannot be read there. Read
the rows and save them. To rename a table with its data, set the option
[`context`](../README.md#rename-a-table-or-column) to the old name.

## Indexes

The database fills a second column with the hash, and `searchable` puts an index on it
(`unique`: a unique one). On PostgreSQL a migration contains:

```sql
"email" text NOT NULL,
"emailHash" character varying(38) GENERATED ALWAYS AS (left("email", 38)) STORED
```

Write migrations with `migration:generate`. On SQLite, do not remove a column and make another
one searchable in the same migration: TypeORM takes it for a new name, and it is refused. An ordinary column of that name would stay
empty, so the package checks it before it uses it for the first time, and refuses
to search if it is wrong. An index over several columns uses the name of the hash property:

```ts
@Entity('members')
@Index(['orgId', 'emailHash'])
export class Member {
  @PrimaryGeneratedColumn() id: number;
  @Column() orgId: number;
  @enc.Column({ searchable: true, normalize: false }) email: string;
}
```

## Values

- Types are strict: searching for `'42'` in a column of type `number` is an error. The
  hash of the text would differ from that of the number, so the search would
  find nothing.
- `0` and `-0` are equal. `NaN` and infinite numbers are refused.
- Text is compared exactly: case, spaces and Unicode form count. Use
  `normalize` for anything else, for example
  `normalize: (name) => name.normalize('NFC').toLowerCase()`.
- `type: 'json'` stores what `JSON.stringify` gives, and cannot be searched.
- Dates keep milliseconds.
