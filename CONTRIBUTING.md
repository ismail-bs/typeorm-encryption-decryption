# Contributing

Thanks for helping. Security problems: please report them privately, see
[SECURITY.md](SECURITY.md).

## Setup

```bash
yarn install
npm test
```

No database server is needed: the tests use SQLite inside the process.

| Task                                         | Command                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Lint, format, types                          | `npm run lint`, `npm run format`, `npm run typecheck`                                                                       |
| Tests on TypeORM 1.x                         | `npm test`                                                                                                                  |
| Tests on TypeORM 0.3                         | `TFE_TYPEORM=03 npm test`                                                                                                   |
| On another database                          | `TFE_DB=postgres TFE_DB_URL=postgres://… npm test`; `TFE_DB` is `better-sqlite3`, `sqljs`, `postgres`, `mysql` or `mariadb` |
| Every Node.js, TypeORM and database version  | `npm run test:matrix` (needs Docker, and nvm with Node.js 20, 22, 24 and 26)                                                |
| Types of the build, on both TypeORM versions | `npm run build && npm run test:types`                                                                                       |
| Examples and code samples of the docs        | `npm run build && npm run test:examples`                                                                                    |
| NestJS, Next.js, Bun, Deno, bundlers         | `npm run build && node scripts/runtimes.mjs`                                                                                |
| Benchmark                                    | `npm run build && npm run bench`                                                                                            |
| API reference                                | `npm run docs` (writes `docs/api/`)                                                                                         |
| Every release gate                           | `npm run gates`                                                                                                             |

The tests create and drop databases of their own on the server, with names that
start with `tfe_test_`. Still, never use a server that holds real data.

## The one rule

A query on an encrypted column gives the right result or an error. So:

- The guard (`src/guard.ts`) is an allow-list. Allow a new form of SQL only when
  you can show that it is right on every database and both TypeORM versions.
- Every new form needs a line in `test/guard.spec.ts` (the exact SQL before and
  after, or the refusal) and a test that runs it on a database.
- A wrong refusal is a bug. A wrong result is a security problem.

`test/random.spec.ts` does random things through repositories and query builders
on two databases, one with ordinary and one with encrypted columns, and compares
the results. `test/sqltext.spec.ts` does the same with random SQL. After a change
to the guard, run both for longer with another seed, on every database:

```bash
TFE_SEED=7 TFE_OPS=10000 TFE_SHAPES=50000 npx vitest run random sqltext
```

Then check that they still find mistakes: break the guard on purpose, and see
them fail.

## Changes that need extra care

- **Stored format** (`src/crypto.ts`): never change how existing values are
  read. A new format gets a new prefix (`tfe2`), golden values in the tests and
  a decision in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Golden values are
  never changed to make a test pass.
- **New TypeORM versions:** the package uses parts of TypeORM that are not public
  API. The list is at the top of `src/protect.ts`. The `canary` workflow runs the
  tests on the newest versions twice a week.
- **Dependencies:** the package has none at run time, and stays so.

## Comments and docs

Explain why, not what. Every module starts with a header: responsibility, what
it depends on, what uses it. Security code says which attack it prevents. Every
export has TSDoc with `@param`, `@returns`, `@throws` with the code, `@example`
and `@since`. TODO only with a reason and an issue link. No secrets and no
real-looking personal data anywhere.

## Commits and pull requests

Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), each passing
build, lint and tests. Add a changeset for changes that users notice
(`npx changeset`).

CI tests a pull request on the oldest and newest Node.js and databases. Pushes
to `main`, a weekly run and a manual run test every combination.
