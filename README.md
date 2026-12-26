# typeorm-encryption-decryption

[![npm version](https://img.shields.io/npm/v/typeorm-encryption-decryption.svg)](https://www.npmjs.com/package/typeorm-encryption-decryption)
[![CI](https://github.com/ismail-bs/typeorm-encryption-decryption/actions/workflows/ci.yml/badge.svg)](https://github.com/ismail-bs/typeorm-encryption-decryption/actions/workflows/ci.yml)
![types: included](https://img.shields.io/badge/types-included-blue.svg)
[![license: MIT](https://img.shields.io/npm/l/typeorm-encryption-decryption.svg)](LICENSE)

**Field-level encryption for TypeORM, on PostgreSQL, MySQL, MariaDB and SQLite.** Columns are encrypted with AES-256-GCM in your application, before they reach the database, and decrypted when you read them. You can still find a user by an encrypted email, make it unique, and upsert by it.

- One decorator, `@enc.Column()`, for text, numbers, booleans, big integers, dates, bytes and JSON
- Exact search with the normal `findBy`, `Equal`, `Not` and `In`, on an index
- A query that cannot work on encrypted data (`Like`, `MoreThan`, sorting) **stops with a clear error** instead of returning wrong rows
- Unique encrypted columns that the database enforces
- Key rotation while your application runs, keys from AWS KMS, Google Cloud KMS, Azure Key Vault or Vault
- No database extension, no service, no account, no runtime dependencies
- TypeORM 0.3 and 1.x, NestJS, `synchronize` and `migration:generate`

```bash
npm install typeorm-encryption-decryption
```

## Contents

- **Start:** [Quick start](#quick-start) · [NestJS](#nestjs) · [Keys](#keys) · [Column options](#column-options) · [What you can search by](#what-you-can-search-by)
- **Use:** [Unique values and upserts](#unique-values-and-upserts) · [Upper and lower case](#upper-and-lower-case) · [Encrypt an existing column](#encrypt-an-existing-column) · [Rename a table or column](#rename-a-table-or-column)
- **Keys and operations:** [Change the encryption key](#change-the-encryption-key) · [Change the search key](#change-the-search-key) · [Keys from a KMS](#keys-from-a-kms-or-vault) · [Status of a table](#see-how-a-table-is-encrypted)
- **Reference:** [Limitations](#limitations) · [Errors](#errors) · [Security](#security) · [Checklist for production](#checklist-for-production) · [Supported versions](#supported-versions) · [Performance](#performance)
- **Choosing:** [Compared with other ways](#compared-with-other-ways) · [FAQ](#faq)

## Quick start

**1.** Create two keys, one for encryption and one for search:

```bash
npx typeorm-encryption-decryption generate-key --count 2
```

Put them in your environment as `FIELD_KEY` and `SEARCH_KEY`.

**2.** Use `@enc.Column()` instead of `@Column()`, and wrap your data source with `enc.protect()`:

```ts
import { createEncryption } from 'typeorm-encryption-decryption';
import { Column, DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';

export const enc = createEncryption({
  keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
  searchKey: () => process.env.SEARCH_KEY!,
});

@Entity('users')
export class User {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  name: string;

  @enc.Column({ unique: true, normalize: (email) => email.trim().toLowerCase() })
  email: string;

  @enc.Column({ nullable: true })
  ssn: string | null;
}

export const dataSource = enc.protect(
  new DataSource({ type: 'postgres', url: process.env.DATABASE_URL, entities: [User] }),
);
```

**3.** Create the migration as usual (`typeorm migration:generate`). It needs no keys.

If you run migrations with a `DataSource` of their own, give it the same `entities`. Without them TypeORM does not create its table `typeorm_metadata` in an empty database, and the migration stops with an error. MySQL and MariaDB keep the tables that it made before the error: drop them before you try again.

**4.** Write and read as usual:

```ts
const users = dataSource.getRepository(User);
await users.save({ name: 'Ada', email: 'Ada@example.com', ssn: '000-00-0000' });

const ada = await users.findOneBy({ email: 'ada@example.com' });
console.log(ada?.ssn); // '000-00-0000'
// in the database: "tfe1.92344d59b1384d0c….k1.wDo…"
```

If you forget `enc.protect()`, reading and writing encrypted columns is an error. Nothing is stored unencrypted.

Runnable examples, no database server needed: [basics](examples/basic.ts), [upserts](examples/upsert.ts), [key rotation](examples/key-rotation.ts), [encrypt an existing table](examples/existing-table.ts), [keys from a KMS](examples/key-provider.ts), [NestJS](examples/nestjs.ts).

## NestJS

Give `TypeOrmModule` a `dataSourceFactory`, which only `forRootAsync` has. Everything else stays the same, also `forFeature` and `@InjectRepository`:

```ts
import { TypeOrmModule } from '@nestjs/typeorm';
import { createEncryption } from 'typeorm-encryption-decryption';
import { DataSource } from 'typeorm';

const enc = createEncryption({ keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }] });

export const database = TypeOrmModule.forRootAsync({
  useFactory: () => ({
    type: 'postgres',
    url: process.env.DATABASE_URL,
    autoLoadEntities: true,
  }),
  dataSourceFactory: async (options) => enc.protect(new DataSource(options!)).initialize(),
});
```

If you load `.env` with `ConfigModule`, pass the keys as functions, as above: they are read when the first value is encrypted, after the configuration is loaded.

## Keys

A key is 32 random bytes: base64 (as `generate-key` prints it), 64 hex characters, or a `Buffer`. Readable text, such as a passphrase, is not a key and is refused.

- `keys` encrypt the values. The first one encrypts, all of them decrypt. Every value names its key by `id`, so never reuse an id for another key.
- `searchKey` makes the hashes for searching. You need it only for `searchable` and `unique` columns.
- Pass functions, as above, and the keys are read when the first value is encrypted. The TypeORM command line can then load your entities without any keys.

Keep keys in a secret manager or in environment variables, never in code, and back them up **apart from the database**. Without the encryption key the data is lost. (A lost search key is not: stop writing, set a new one and run `reencrypt()`. Until it has finished, searches do not find the old values and `unique` does not see them.)

## Column options

| Option                                    |                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                                    | `text`, `number`, `boolean`, `bigint`, `date`, `bytes` or `json`. Taken from the TypeScript type if you leave it out, as in `@Column()`. Write it for objects and lists (`json`) and for types with more than one part, such as `number \| null`, which count as text. |
| `searchable`                              | Allow [exact search](#what-you-can-search-by)                                                                                                                                                                                                                          |
| `unique`                                  | No two rows with the same value. Includes `searchable`                                                                                                                                                                                                                 |
| `normalize`                               | [Which values count as the same](#upper-and-lower-case) in searches and for `unique`                                                                                                                                                                                   |
| `context`                                 | The name a value is bound to, see [renaming](#rename-a-table-or-column)                                                                                                                                                                                                |
| `nullable`, `name`, `select`, `insert`, … | As in TypeORM; also `update` and `comment`                                                                                                                                                                                                                             |

`null` is stored as `null`. A value of the wrong type is an error, not a conversion. `esbuild`, `tsx` and Vite do not pass TypeScript types on: write `type` there for everything but text.

A `default` is refused, because the database would store it as readable text. Set it in the class: `status = 'new'`. Primary keys, relations, `CHECK` and indexes on an encrypted column are refused as well; the error says what to use instead.

## What you can search by

| Query on a `searchable` column                                                                       |                          |
| ---------------------------------------------------------------------------------------------------- | ------------------------ |
| `{ email }`, `Equal`, `Not`, `In`, `Not(In(…))`, `Any` (PostgreSQL), also over relations             | works, on an index       |
| The same in `update()`, `delete()`, `softDelete()`, `count()`, `exists()`, `upsert()`                | works                    |
| Query builder: `where({ email })`, `where('u.email = :email', { email })`, `IN (:...emails)`         | works                    |
| **Query on any encrypted column**                                                                    |                          |
| `IsNull`, `Not(IsNull())`, `COUNT(u.email)`, selecting it, joins and pages of rows that have it      | works                    |
| `Like`, `ILike`, `MoreThan`, `LessThan`, `Between`, `order`, `groupBy`, `distinct`, `sum`, functions | clear error              |
| `getRawMany()`, `getRawOne()`                                                                        | gives the encrypted text |

An error comes from `UnsupportedQueryError`, before anything is sent to the database. More forms, and SQL that you write yourself: [docs/QUERYING.md](docs/QUERYING.md).

To sort or search by a part of a value, store that part in a column of its own if you can accept that it is less secret, for example the last 4 digits in a second encrypted `searchable` column.

## Unique values and upserts

`unique: true` makes the database refuse a second row with the same value, and `upsert()` can use the column:

```ts
await users.upsert({ name: 'Ada', email: 'ada@example.com' }, ['email']);
```

A searchable or unique column gets a second column in the table, `emailHash`, which the database fills from the encrypted value. You never see it in your entities. Its name is useful for one thing, a unique rule over several columns:

```ts
@Entity('accounts')
@Index(['tenantId', 'loginHash'], { unique: true })
export class Account {
  @PrimaryGeneratedColumn() id: number;
  @Column() tenantId: number;
  @enc.Column({ searchable: true, normalize: false }) login: string;
}
```

Rows deleted with `softDelete()` keep their value taken, as with an ordinary unique column.

## Upper and lower case

`normalize` changes a value before it is compared. The stored value stays as it was written. With the email column of the quick start, `ada@example.com` finds `Ada@example.com`, and both cannot exist at the same time.

**On MySQL and MariaDB you must choose** for every searchable text column. With their usual settings these databases ignore upper and lower case in ordinary columns, and accents too (`jose` finds `José`). An encrypted column cannot do that by itself. A login that looks up an email would stop finding users, so the package does not start until you say what you want:

```ts
class Choice {
  @enc.Column({ searchable: true, normalize: (value) => value.toLowerCase() }) either: string;
  @enc.Column({ searchable: true, normalize: false }) exact: string;
}
```

To ignore accents as well: `value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()`.

After changing `normalize`, run [`reencrypt()`](#change-the-encryption-key). Until it is finished, searches do not find the old rows, and duplicates of them are not noticed.

**A column that already has encrypted values** becomes searchable in the same way. Add `searchable: true`, migrate, and run `reencrypt()`. If it must be unique, change it to `unique: true` only after that: the migration then stops at duplicates. A search that comes too early gives the warning `TFE_KEY005`, if one of the first 100 rows of the table is an old one.

## Encrypt an existing column

Add an encrypted column next to the readable one, let the application write both, copy the old values in small steps, look for duplicates, switch to the new column, and drop the old one. A complete script: [examples/existing-table.ts](examples/existing-table.ts). It works the same way if the old column uses another encryption package.

**Do not change `@Column()` to `@enc.Column()` on a column that has data.** What happens depends on the database and the type. TypeORM may drop the column with its values and add an empty one, or stop with an error, or leave the readable values where they are. Then they cannot be read through the entity, and the hash column holds a copy of their first 38 characters. During development, drop the column or the table first.

Give the new column a new name in the database. If it must have the old name, your first migrations still create it as an ordinary column, perhaps with `UNIQUE` or a default, and the package refuses that when they run on an empty database, for example in CI. Run the migrations with a `DataSource` that has the same entities, but no `protect()`.

The readable values stay in old backups and in the logs of the database until those are deleted.

Adding a searchable column to a large PostgreSQL table rewrites the table and blocks it while that runs. Plan it, or add it when traffic is low.

## Rename a table or column

A value is bound to the name of its table and column in the database, without an `entityPrefix`, so that it cannot be moved to another place.

**Only the property gets a new name:** keep the old one for the database, with `name: 'email'`. Nothing changes there. (In a `searchable` or `unique` column, `name` also changes the name of the hash column, from `emailHash` to `email_hash`: `migration:generate` creates the new one.)

**The table gets a new name:** before you rename a table **that holds data**, set `context` to its old name:

```ts
@Entity('members') // was: users
export class Member {
  @PrimaryGeneratedColumn() id: number;
  @enc.Column({ unique: true, context: 'users.email' }) email: string;
}
```

Without it, reading the old values is an error and **searches do not find them**.

**The table moves to another schema or database:** the same, if `@Entity()` names it. With `@Entity({ schema: 'app' })`, a value is bound to `app.users.email` instead of `users.email`, so set `context` when you add, remove or change `schema` or `database` there. The options `schema`, `database` and `entityPrefix` of the data source are not part of it.

Two columns cannot have the same `context`. If a new column takes the old name of another one, give it a `context` of its own, such as `users.email2`.

**The column gets a new name in the database:** set `context` in the same way, and write the first migration yourself, because `migration:generate` would drop the column with its data and add an empty one. The hash column is made from the encrypted one, so it goes first:

```ts
import type { QueryRunner } from 'typeorm';

export async function up(queryRunner: QueryRunner) {
  await queryRunner.dropColumn('users', 'emailHash'); // only if it is searchable or unique
  await queryRunner.renameColumn('users', 'email', 'mail');
}
```

Then run `migration:generate`: it adds the new hash column, which the database fills by itself.

## Change the encryption key

1. Create a key and put it **first**, with a new id: `keys: () => [{ id: 'k2', … }, { id: 'k1', … }]`. Deploy everywhere. New values use `k2`, old ones stay readable.

   With several servers, deploy `[k1, k2]` first and `[k2, k1]` after that. Otherwise a server that has not restarted yet cannot read what the new ones write.

2. Write the old values again:

   ```ts
   import { encryptionStatus, reencrypt } from 'typeorm-encryption-decryption';
   import type { DataSource, EntityTarget } from 'typeorm';

   export async function rotate(dataSource: DataSource, entity: EntityTarget<object>) {
     await reencrypt(dataSource, entity, { onProgress: ({ scanned }) => console.log(scanned) });
     console.log(await encryptionStatus(dataSource, entity));
   }
   ```

   This is safe while the application runs: a row that changes at the same moment is read again, never overwritten. It can be stopped and started again. It does not touch `@VersionColumn()` and `@UpdateDateColumn()`, and subscribers do not run.

3. When `encryptionStatus()` no longer counts values with `k1` in any table, remove `k1`. Keep it as long as you keep backups that need it. If you use the query cache of TypeORM, clear it first: it can hold values with `k1` until they expire.

## Change the search key

All running servers must know the new key **before** one of them writes with it, or searches miss rows for a while. So deploy each step everywhere before the next one:

1. `searchKey: () => [oldKey, newKey]`
2. `searchKey: () => [newKey, oldKey]`
3. Run `reencrypt()` on every table with searchable columns, until `encryptionStatus()` shows `otherSearchKey: 0`.
4. `searchKey: () => newKey`

While there are two keys, a search looks for both hashes. One value can then have two hashes, so **the database can miss a duplicate** of a unique column, and upserts on that table are refused. Keep this time short, or do it in a maintenance window. `reencrypt()` stops at a duplicate and tells you the primary key of the row.

During this time, look for a unique value yourself before you save a new or changed one. Without that, someone can register a second time with an email that exists, and then log in to the new, empty account. A search sees both hashes, the unique index only one:

```ts
const isTaken = await users.exists({ where: { email }, withDeleted: true });
if (isTaken) throw new Error('This email is already registered');
```

Two requests at the same moment can still both pass this check. `reencrypt()` finds that too.

## Keys from a KMS or vault

`createKeyProvider` loads the keys when your application starts, and can refresh them. Your own code makes the call, so any KMS works:

```ts
import { DecryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { createEncryption, createKeyProvider } from 'typeorm-encryption-decryption';

const kms = new KMSClient({});
const unwrap = async (wrapped: string) => {
  const input = { CiphertextBlob: Buffer.from(wrapped, 'base64') };
  return Buffer.from((await kms.send(new DecryptCommand(input))).Plaintext!);
};

export const keyProvider = createKeyProvider({
  load: async () => ({
    keys: [{ id: 'k1', key: await unwrap(process.env.WRAPPED_FIELD_KEY!) }],
    searchKey: await unwrap(process.env.WRAPPED_SEARCH_KEY!),
  }),
  refreshInterval: 15 * 60 * 1000, // optional
  onError: (error) => console.error('key refresh failed', error),
});
export const enc = createEncryption({ keyProvider });

// where your server starts, before the first query:
await keyProvider.ready();
```

Until the keys are loaded, every query with a value of an encrypted column is an error. If a refresh fails, the loaded keys stay in use. The search key cannot change while the process runs.

## See how a table is encrypted

```ts
console.log(await encryptionStatus(dataSource, User));
// {
//   email: { values: 1200, nulls: 3, keys: { k1: 1000, k2: 200 },
//            withoutHash: 0, otherSearchKey: 0, notEncrypted: 0 },
//   ssn: { … }
// }
```

It reads the whole table and decrypts nothing.

## Limitations

- **No sorting, ranges, `Like` or full-text search** on encrypted columns. You get an error, not a wrong result.
- **SQL that you write as text is checked, but not guaranteed.** Repositories, `EntityManager` and find options give the right result or an error. Text in `where('…')`, `Raw()` or `dataSource.query()` goes through the same check, and what the check does not know is refused. But SQL has very many forms, so this package does not promise it.
- **Only this data source is checked.** Another program, `psql`, or a second `DataSource` without `protect()` can compare or delete rows by the encrypted text. It cannot read or write values through the entity.
- **PostgreSQL, MySQL and MariaDB: run `migration:generate` on a database with the same name as the one the migrations were first made on.** TypeORM stores the name with every generated column. On a database with another name it wants to create or change the hash column again, in every new migration. It does so with all generated columns.
- **A value that you also compare with an ordinary column is sent readable.** In a search box such as `where: [{ name: q }, { email: q }]`, an email address that someone types reaches the database through `name`, and perhaps its log. Decide in your application which column to search, for example by the `@`.
- **`getRawMany()` and `query()` return the encrypted text.** Use `getMany()`.
- **Search shows which rows are equal.** Anyone who can read the table sees which rows have the same value in a `searchable` column, and how often. Do not make a column searchable if it has few possible values, such as a gender or a diagnosis.
- **A guess can be confirmed** by someone who can read your database and also use your application: they save or search for a value and compare the hashes. [More about this](docs/SECURITY-MODEL.md#which-columns-should-be-searchable).
- **Lengths are visible.** The stored text grows with the value, and with the number of digits of a number.
- **A value is bound to its column, not to its row.** Someone who can write to your database, but has no key, can copy a value to another row of the same column or put back an old one.
- **Bigger rows.** A stored value is its text in base64 plus about 50 characters. A searchable one has 40 more, a second column of 38 characters, and an index.
- `UNION`, `WITH` and views on a table with encrypted columns are refused, and so is `DISTINCT` with an encrypted column.
- `reencrypt()` needs a primary key whose values have an exact text. `FLOAT` on MySQL and MariaDB, and `BLOB` on SQLite, give a clear error.
- Entities defined with `EntitySchema` cannot have encrypted columns. They can be in the same data source.
- With TypeORM 0.3 on PostgreSQL, searchable columns do not work with the data source option `schema`, because of an error in TypeORM that is fixed in 1.0. `@Entity({ schema })` works.

## Errors

All errors extend `EncryptionError` and have a `code`. No message contains a value or a key. The package also removes the values of encrypted columns from the `EntityNotFoundError` of `findOneByOrFail()` and similar methods. (Not a value that you pass to `Raw()` in a condition on another column.)

| Class                   | `code`                | Meaning                                             |
| ----------------------- | --------------------- | --------------------------------------------------- |
| `EncryptionConfigError` | `ERR_TFE_CONFIG`      | Wrong options, keys or column definition            |
| `EncryptionError`       | `ERR_TFE_ENCRYPT`     | The value has the wrong type                        |
| `DecryptionError`       | `ERR_TFE_DECRYPT`     | Wrong key, or the stored value was changed or moved |
| `UnsupportedQueryError` | `ERR_TFE_UNSUPPORTED` | This query cannot work on encrypted data            |
| `KeysUnavailableError`  | `ERR_TFE_KEYS`        | The key provider has no keys yet                    |

A duplicate in a unique column is the ordinary `QueryFailedError` of TypeORM. It contains the hash, not the value.

## Security

- AES-256-GCM from Node.js, with a new random nonce every time a value is encrypted. A value that was changed, or copied from another column, is an error.
- The search hash is HMAC-SHA-256 with its own key, different for every column, shortened to 128 bits.
- It protects against someone who gets the database, a dump, a backup or a replica. It does not protect against someone who controls your application or has the keys.
- What is protected and what is not, in detail: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). Report a problem: [SECURITY.md](SECURITY.md). There was no independent security audit.

## Checklist for production

1. Keys are in a secret manager, and a backup of them is **not** stored with the database backup.
2. `FIELD_KEY` and `SEARCH_KEY` are two different keys, and differ between staging and production.
3. Every `new DataSource()` of your code goes through `enc.protect()`, also in scripts, seeds and tests.
4. `synchronize` is off in production, and migrations made by `migration:generate` create the hash columns. The package asks the database once whether they are right, and refuses to search if not.
5. Your logs do not contain the values: turn off logging of request bodies. (TypeORM's own query log shows only encrypted parameters for these columns.)
6. You tried a restore: a backup of the database plus a backup of the keys gives readable data.
7. A value from a request is there before you search with it. TypeORM 0.3 leaves out a condition that is `undefined`, so `findOneBy({ email: undefined })` returns the first user. That is the same without encryption.
8. You know [how to change a key](#change-the-encryption-key), and did it once on staging.

## Supported versions

|             |                                                                                                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeORM     | `0.3.31` and later 0.3, `1.1.4` and later 1.x                                                                                                                                                  |
| PostgreSQL  | 15 to 19, with `pg`                                                                                                                                                                            |
| MySQL       | 8.0, 8.4 and 9.7, with `mysql2`, in strict mode (the default)                                                                                                                                  |
| MariaDB     | 10.11, 11.4, 11.8 and 12.3, with `mysql2` and `type: 'mariadb'`                                                                                                                                |
| SQLite      | `better-sqlite3` and `sql.js`                                                                                                                                                                  |
| Node.js     | 20 and later. TypeORM 1 itself needs 20.19, 22.13 or 24.11.                                                                                                                                    |
| Also tested | NestJS 10 to 12 (`tsc` and SWC), Bun, Deno, Next.js 14 to 16, Vite, webpack, Rspack, Rollup, esbuild, `tsx`, Jest, Vitest                                                                      |
| Not yet     | SQL Server, Oracle, CockroachDB, Aurora Data API, MongoDB: `protect()` refuses them. (For Mongoose there is a [sister package](https://www.npmjs.com/package/mongoose-encryption-decryption).) |

`protect()` wraps methods of the one `DataSource` that it gets, and of the query runners, managers and builders that this data source creates ([the list](src/protect.ts)). TypeORM's own classes are not changed, and statements on ordinary tables are sent exactly as they are.

It cannot run in a browser or on an edge runtime without `node:crypto`.

## Performance

A table with three encrypted text columns, compared with the same table without encryption, on a PostgreSQL server on the same machine. The ranges are wide because the computer was busy with other work; the last column is what encryption adds:

|                               | Not encrypted       | 3 encrypted columns | Difference in the same run |
| ----------------------------- | ------------------- | ------------------- | -------------------------- |
| Find one row by email, median | 0.18 – 1.38 ms      | 0.22 – 1.65 ms      | 0.04 – 0.27 ms             |
| Update one row by id, median  | 0.16 – 0.72 ms      | 0.18 – 0.81 ms      | 0.02 – 0.09 ms             |
| Insert in batches, rows/s     | 46,900 – 85,300     | 22,900 – 40,300     | 4 – 7 µs for each value    |
| Read all, rows/s              | 655,500 – 1,040,000 | 55,100 – 84,700     | 4 – 6 µs for each value    |

Reading costs about 4 to 8 µs for each encrypted value, which you notice when you read many thousands of rows at once: select only the columns you need. Rows take 1.6 to 2 times the space in this test. MySQL, MariaDB, SQLite and how this was measured: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Compared with other ways

Checked on 2026-12-24, from the source and npm page of each project.

|                                  | This package     | A `transformer` of your own | [`typeorm-encrypted`](https://www.npmjs.com/package/typeorm-encrypted) 0.8.0 | `pgcrypto`             |
| -------------------------------- | ---------------- | --------------------------- | ---------------------------------------------------------------------------- | ---------------------- |
| Where it encrypts                | your application | your application            | your application                                                             | the database           |
| The database sees keys or values | no               | with SQL text conditions    | with SQL text conditions                                                     | yes                    |
| Exact search                     | yes, on an index | only with a fixed IV        | only with a fixed IV                                                         | slow, or you build it  |
| Unique values                    | yes              | only with a fixed IV        | only with a fixed IV                                                         | you build it           |
| `Like`, `MoreThan`, sorting      | an error         | no error, wrong rows        | no error, wrong rows                                                         | works after decryption |
| Change the key                   | built in         | you build it                | you build it                                                                 | you build it           |
| TypeORM 1.x                      | yes              | yes                         | not in its peer range (`^0.3.7`)                                             | yes                    |

"A fixed IV" means that the same value is always encrypted to the same text, with the same key and no randomness. In every column with that key, anyone who reads the database sees which values are equal.

If you use Drizzle ORM, the sister package is [drizzle-encryption-decryption](https://www.npmjs.com/package/drizzle-encryption-decryption).

## FAQ

**Can I look at the data in a database tool?** You see the encrypted text.

**Can I join on an encrypted email?** No. Hashes are different for every column on purpose, so that nobody can compare two tables. Join on an id.

**Do subscribers and listeners see readable values?** Yes. `beforeInsert`, `afterLoad` and the others work with the entity, which has the readable values.

**How do I move from `typeorm-encrypted`?** Keep the old column with its transformer, add an `@enc.Column()` next to it, and [copy the values](#encrypt-an-existing-column). Both packages work in one entity.

**Can I use it with the query cache?** Yes. The cache holds the encrypted text and the search hash, no readable value of an encrypted column.

**Is this enough for GDPR, HIPAA or PCI DSS?** Encryption of fields helps with such rules, but no package makes you compliant. Ask someone who knows your case.

**What happens if this package is no longer maintained?** The format is [documented](docs/ARCHITECTURE.md#stored-format) and uses only standard cryptography. You can decrypt your data with 15 lines of Node.js.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

MIT
