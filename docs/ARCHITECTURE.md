# Architecture

How the package works inside, and why. For using it, see the
[README](../README.md) and [QUERYING.md](QUERYING.md).

## Parts

```mermaid
flowchart LR
  app[Your entities and queries] --> encryption[encryption.ts<br/>createEncryption]
  app --> maintenance[maintenance.ts<br/>reencrypt, status]
  encryption --> columns[columns.ts<br/>column and its transformer]
  encryption --> protect[protect.ts<br/>wraps one DataSource]
  protect --> guard[guard.ts<br/>checks and rewrites SQL]
  guard --> sql[sql.ts<br/>splits SQL into tokens]
  columns --> codec[codec.ts<br/>value to bytes]
  columns --> crypto[crypto.ts<br/>format, AES, HMAC]
  encryption --> keys[keys.ts<br/>key providers]
  keys --> crypto
  maintenance --> protect
```

`crypto.ts`, `codec.ts` and `keys.ts` know nothing about TypeORM. `guard.ts` and
`sql.ts` only know SQL.

## Writing and reading

```mermaid
sequenceDiagram
  participant A as Application
  participant T as TypeORM
  participant C as Column transformer
  participant G as Guard
  participant D as Database
  A->>T: save({ email })
  T->>C: to(email)
  C-->>T: sealed value, not yet encrypted
  T->>G: INSERT … VALUES (?), [sealed value]
  G->>G: hash with search key, encrypt with first key
  G->>D: INSERT … VALUES (?), ["tfe1.…"]
  D->>D: fill emailHash from email
  A->>T: findOneBy({ email })
  T->>G: … WHERE email = ?, [sealed value]
  G->>D: … WHERE emailHash = ?, [hash]
  D-->>T: rows with stored values
  T->>C: from(stored value)
  C->>C: check tag and column, decrypt
  T-->>A: entities with readable values
```

A **sealed value** is an object that holds the readable value privately. Printing
it shows `[encrypted value]`, and every database driver throws when it gets one. Only the
guard can open it. So a value that takes a way the guard does not know causes an
error, and is not sent.

## How a statement is checked

```mermaid
flowchart TD
  s[Statement and values] --> t{Uses a table with<br/>encrypted columns?}
  t -- no --> v{A sealed value<br/>among the values?}
  v -- no --> same[Sent exactly as it is]
  v -- yes --> refuse[UnsupportedQueryError]
  t -- yes --> read{Can every part<br/>be read with certainty?}
  read -- no --> refuse
  read -- yes --> col[Each mention of an encrypted column]
  col -- "= <> IN with a parameter,<br/>searchable" --> hash[Compare the hash column]
  col -- "IS NULL, COUNT, plain select" --> keep[Leave as it is]
  col -- "written, with a sealed value" --> enc[Encrypt]
  col -- anything else --> refuse
  hash --> send[Sent to the database]
  keep --> send
  enc --> send
```

`protect()` wraps methods of the one data source that it gets, and of the query
runners and builders which that data source makes. The classes of TypeORM are not
changed, so another data source in the same process is not touched. What is wrapped is
listed at the top of [src/protect.ts](../src/protect.ts).

## Stored format

A value is one text:

```text
tfe1.HASH.SEARCHKEYID.KEYID.BODY
```

| Part          | Content                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tfe1`        | Version of the format                                                                                                                                                          |
| `HASH`        | First 128 bits of HMAC-SHA-256 with the search key over `tfe1`, a zero byte, the context, a zero byte and the plaintext; 32 hex digits. Empty if the column is not searchable. |
| `SEARCHKEYID` | First 8 hex digits of HMAC-SHA-256 with the search key over `tfe1 search key id`. Empty like the hash.                                                                         |
| `KEYID`       | The `id` of the encryption key: 1 to 16 letters, digits, `_` or `-`. Readers accept 32.                                                                                        |
| `BODY`        | base64url, without padding, of nonce (12 bytes), ciphertext and tag (16 bytes)                                                                                                 |

- **Context** is `table.column`, with the schema or database in front if
  `@Entity()` names one (not for `public`), or the option `context`. The options
  of the data source, such as `entityPrefix`, are not part of it. A dot or
  backslash inside a name is written with a backslash in front.
- **Additional authenticated data** is everything before the last dot, a zero
  byte, and the context.
- **Plaintext** is one byte for the type (`s` text, `n` number, `b` boolean, `i`
  bigint, `d` date, `j` JSON, `B` bytes) and the value as UTF-8 text, or the
  bytes themselves. For the hash, the value after `normalize`.
- The **hash column** holds the first 38 characters, `tfe1.HASH.`. It is a stored
  generated column.

You can read a value without this package:

```js
import { createDecipheriv } from 'node:crypto';

// key: 32 bytes. context: 'users.email'. Returns the type letter and the value.
function decryptStored(stored, key, context) {
  const dot = stored.lastIndexOf('.');
  const body = Buffer.from(stored.slice(dot + 1), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${stored.slice(0, dot)}\0${context}`));
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]);
  return [plain.toString('utf8', 0, 1), plain.toString('utf8', 1)];
}
```

A test runs exactly this code against stored golden values.

Every later version of the package reads this format. A new format gets a new
prefix, and an older package that meets it says that it must be updated.

## Decisions

### ADR 0001: Check the SQL, not the calls

TypeORM has many ways to make a query, and transformers alone are not enough:
TypeORM does not call them for `where('u.email = :email')`, and with `Like()`
it sends a transformed value that matches nothing. All ways end in one
place, the query runner. So the guard reads the final SQL there. The cost: it must
read the SQL of four databases, and refuse what it cannot read.

### ADR 0002: An allow-list

The guard refuses what it does not know. A new feature of TypeORM is then a
refused query that can be added later, not a leak or a wrong result.

### ADR 0003: Wrap one data source

Changing the classes of TypeORM would protect every data source without a call.
But an application can hold two copies of TypeORM, and a library that changes
another one for the whole process surprises people. The cost: a forgotten
`protect()`. It is safe, because encrypted columns cannot be written or read then:
their transformer answers with an error until `protect()` has bound it to a table.

### ADR 0004: The database fills the hash column

Two columns that the application must keep the same would differ one day. A
generated column cannot: the hash is part of the encrypted value, where it is
authenticated, and the database copies it. With an ordinary column a unique
index and an upsert work as TypeORM expects, on all four databases. Before its first use
the package asks the database whether the column is really generated, because a hand-written
migration can make an ordinary one, and searches would silently find nothing.

### ADR 0005: `normalize` must be chosen on MySQL and MariaDB

Their usual collations ignore upper and lower case. After encrypting an email
column, a login would no longer find `Ada@example.com` by `ada@example.com`,
without any error. The package cannot know which one is wanted, so it asks.

### ADR 0006: Bind values to the column, not to the row

With the primary key in the authenticated data, a value could not be copied to
another row. But the key of a new row is often made by the database after the
value has been encrypted, and `update({ role: 'admin' }, …)` does not know
the rows it changes. The limit is documented in [SECURITY-MODEL.md](SECURITY-MODEL.md).

### ADR 0007: Exact search only

Order-preserving or partial-match schemes tell anyone who reads the table far
more about the values. Rows with equal values are the one thing this package
reveals, and only for columns that opt in.

### ADR 0008: A fingerprint of the search key in every value

With a wrong search key, reading works and every search finds nothing. The
fingerprint makes this visible: reading such a value gives the warning
`TFE_KEY002`, the first search looks for them among the first 100 rows, and
`encryptionStatus()` counts them.

### ADR 0009: Refuse upserts while two search keys are in use

One value then has two possible hashes. Searches look for both. An upsert cannot:
the database would insert a second row.

### ADR 0010: Refuse server settings that lose data

Without strict mode, MySQL and MariaDB cut a value that is too long and only give
a warning. A cut value can never be decrypted. The package refuses to start.

### ADR 0011: No runtime dependencies

Everything needed is in `node:crypto`. Each dependency would be more code that
sees keys and values. A parser for SQL was looked at and rejected for the same
reason. It is also not needed: the guard only has to know the forms that are right.

### ADR 0012: Test with random statements

Reviews by hand found holes in the guard, some of them opened by the fix of the
last one. `test/sqltext.spec.ts` builds random SQL with confusing names, and
`test/random.spec.ts` random calls of TypeORM. Both run on ordinary and on
encrypted tables, and fail on any difference that is not a refusal.
`test/tables.spec.ts` lets the database be the judge: it names a table that does not
exist, and when the database misses it, the guard must have seen it too. They were
checked with holes put into the guard on purpose: a test that does not find those
proves nothing.

## Warnings

Sent once per process with `process.emitWarning` (`TFE_KEY002` and `TFE_KEY005`:
once for a column):

| Code         | Meaning                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TFE_KEY001` | A key provider could not refresh its keys. The loaded ones stay in use.                                                                                                                                          |
| `TFE_KEY002` | The column holds values whose hash was made with an unknown search key. Searches do not find them: check the key, or run `reencrypt()`. Found when one is read, or among the first 100 rows at the first search. |
| `TFE_KEY003` | A key provider returned another search key than the one in use. Restart to use it.                                                                                                                               |
| `TFE_KEY004` | A key provider no longer returns the key that encrypted new values until then. An old version of the secret?                                                                                                     |
| `TFE_KEY005` | The column holds values from before it was searchable. Searches do not find them: run `reencrypt()`. Found when one is read, or among the first 100 rows at the first search.                                    |

## TypeORM internals in use

Listed at the top of [src/protect.ts](../src/protect.ts). They are the same in 0.3
and 1.x, apart from one name. The `canary` workflow runs all tests on the newest
TypeORM versions twice a week.
