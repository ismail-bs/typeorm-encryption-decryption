# Security model

What `typeorm-encryption-decryption` protects, what it does not, and how to
handle keys. This package has not had an independent security audit.

## Threat model

Protected: the values of encrypted columns. Trusted: your application, and
where it gets its keys from. Not trusted: anyone who can read or write the
database, its backups, replicas, dumps, or its traffic and logs.

| Threat                                                    | Protected?                                                                     | How                                                                                                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading the database, a backup, a dump or the query log   | Yes                                                                            | AES-256-GCM in the application. The keys and the values never reach the database.                                                                              |
| Changing a stored value                                   | Yes                                                                            | The authentication tag. Reading gives a `DecryptionError`.                                                                                                     |
| Copying a value to another column or table                | Yes                                                                            | The name of the table and column is authenticated with the value.                                                                                              |
| Changing the hash, the key id or the version of a value   | When it is read                                                                | They are authenticated too, so reading gives an error. A search only compares hashes: it can miss the row, or find another one. See below.                     |
| Writing a readable value into an encrypted column         | When it is read                                                                | Reading it is an error. The database itself accepts any text.                                                                                                  |
| **Copying a value to another row of the same column**     | **No**                                                                         | The value is not bound to its row.                                                                                                                             |
| **Putting back an old value of the same column**          | **No**                                                                         | Values have no version.                                                                                                                                        |
| **Deleting a value or row**                               | **No**                                                                         | `null` is stored as `null`.                                                                                                                                    |
| Seeing which rows have the same value                     | Only without `searchable`                                                      | The search hash is the same for the same value. That is what makes the search possible. Rows changed by one `update()` are visible in every column, see below. |
| Guessing the value behind a hash                          | Only from someone who has neither the search key nor access to the application | The hash has a secret key. See [below](#which-columns-should-be-searchable).                                                                                   |
| Learning the length of a value, or which are `null`       | **No**                                                                         | The stored text grows with the value.                                                                                                                          |
| An attacker who controls your application or has the keys | **No**                                                                         | Out of scope for every encryption in an application.                                                                                                           |

If someone can write to your database and copying between rows matters to you,
for example a password reset address, sign the row in your application or do
not rely on the database for that decision.

**Select the column that you search by.** `findOneBy({ email })` compares hashes in
the database. Someone who can write to the database can put the value of one row
into another, or change only its hash. If the query also selects `email`, a changed hash
is an error. With `select: { id: true, role: true }` nothing is decrypted, and a
login gets the wrong row. (A copy of the whole value is not noticed: see the table.)

**One `update()` gives all its rows the same stored text.** The value is encrypted
once and sent once, as in `update({ ward: 3 }, { diagnosis })`. Whoever reads
the table sees that these rows got the same value, also in a column that is not
searchable. If that matters, update row by row. `reencrypt()` does not separate
such rows, because their key is current.

## Which columns should be searchable

A searchable column shows how many rows share each value, and which. For
emails, phone numbers and ids that is usually acceptable. It is not for a
column with few possible values: in a column `diagnosis` with 20 values, the
most frequent hash is probably the most frequent diagnosis. A searchable
boolean is as good as readable. Hashes differ for every column, so they
cannot be compared between tables.

The secret key of the hash stops someone who has **only** the database. Someone
who also has an account in your application can let it make hashes: they save or
search for `ada@example.com`, and look in the database, or in its query log, for
the row with the same hash. This works for every value they can guess, one at a
time. Every searchable encryption with a hash has this limit. Limit the rate of
sign-ups and searches, and do not make a column searchable if a confirmed guess
would do harm.

## Cryptography

- **Values:** AES-256-GCM from Node.js, a new random nonce of 96 bits every
  time a value is encrypted, a tag of 128 bits. With random nonces, NIST SP
  800-38D allows 2³² values per key.
  [Change the key](../README.md#change-the-encryption-key) long before you have
  written four billion values with it.
- **Search hash:** HMAC-SHA-256 with its own key over the format version, the
  table and column, and the value, shortened to 128 bits.
- **Keys** are 32 random bytes. Readable text is refused, because it can be
  guessed. So is a key of only zero bytes, and a search key that is also an
  encryption key. The package cannot measure how random a key is: a text of
  exactly 43 letters and digits can look like base64. Use `generate-key`.
- There is one format and no option for a weaker one.

## Layers against wrong queries

1. The **query guard** reads every statement that this data source sends. It works
   as an allow-list: an encrypted column is accepted only in the places it knows.
2. A **sealed value** cannot be sent. TypeORM gets an object instead of the readable
   value, and the drivers throw when one reaches them.
3. An encrypted column **without `protect()`** answers with an error when it is read
   or written.

These have limits. SQL that you write as text can contain a readable value in the
text itself, and has so many forms that the guard can miss one. A value inside an
expression that the guard takes for something ordinary is then sent. See
[SQL that you write as text](QUERYING.md#sql-that-you-write-as-text).

What the package trusts: that you call it with the data source that you use.
Code that takes the connection of the driver
(`queryRunner.connect()`, `driver.master`) goes past every check. It gets and sends
stored texts, and nothing is decrypted. With a manager that you make yourself
(`new EntityManager(dataSource)`), queries are checked as usual, but the
`EntityNotFoundError` of TypeORM shows the values that were searched for.

## Keys

- Create them with `npx typeorm-encryption-decryption generate-key` or
  `generateKey()`. Keep them in a secret manager, or encrypted by a KMS, with
  [`createKeyProvider`](../README.md#keys-from-a-kms-or-vault).
- Use different keys for encryption and search, and for every environment.
- Back them up, but not in the same place as the database backups: together
  they are the readable data.
- Losing the encryption key means losing the values. Losing the search key does
  not: stop writing, set a new one, and `reencrypt()` makes new hashes. Until it
  has finished, searches miss the old values and `unique` lets duplicates in.
- A leaked **encryption key** opens every value written with it, also in old
  backups. Change it, run `reencrypt()`, and treat the data as leaked.
- A leaked **search key** opens no value, but lets its holder test guesses, such
  as "is this email in the table?". [Change it](../README.md#change-the-search-key).
- Keys are in the memory of your process. They are not shown by
  `console.log`, `util.inspect` or `JSON.stringify` of any object of this
  package, and never in an error message.
- A key provider fails closed: without keys, every read and write of an
  encrypted value is an error. When a refresh fails, the loaded keys stay.
- Tenants with a database or schema of their own, chosen by the options of the data source,
  share hashes and can read each other's values after a copy in the database, if
  they have the same keys. The options of a data source, such as `database`, `schema`
  and `entityPrefix`, are not part of what a value is bound to. Give each tenant keys
  of its own.
- Do not make copies of a running process that has keys, such as a snapshot of a
  virtual machine that is started several times. The copies would share random
  numbers that must never be used twice, and they contain the keys.

## What this package cannot see

- Your own logs. Do not log request bodies or the entities that you read.
- Errors of the database. A unique index reports the hash, not the value.
- What your subscribers and listeners do. They get the readable values.
- Copies of data from before you encrypted it: old backups, the logs of the
  database, replicas, and deleted rows that the database has not overwritten.

Report a problem privately: [SECURITY.md](../SECURITY.md).
