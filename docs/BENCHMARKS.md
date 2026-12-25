# Benchmarks

What encryption costs, compared with the same table without it.

```bash
npm run build
npm run bench                                                                        # SQLite in memory
TFE_DB=postgres TFE_DB_URL=postgres://postgres:test@127.0.0.1:5432/postgres npm run bench  # a server
```

`TFE_DB` can be `better-sqlite3`, `postgres`, `mysql` or `mariadb`. On a server, the script creates its own database and drops it at the end.

[bench/bench.mjs](../bench/bench.mjs) uses two tables with an id and three text columns: a unique email, a phone number and a note of about 100 characters. In one of them all three are encrypted, and the email can be searched. It writes 5,000 rows in batches of 500 and reads them back (median of 7 rounds), then runs 1,000 single actions on each table. The tables take turns, and the first actions are not counted.

## Results

The lowest and highest of five runs, on a laptop that was busy with other work at the same time. That is why the ranges are wide. **Look at the last column:** both tables had the same noise, so it tells what encryption adds. The servers ran on the same machine and kept their data in memory or on its disk; a real server and network add their own time to both tables.

| PostgreSQL                           | Not encrypted       | 3 encrypted columns | Difference in the same run |
| ------------------------------------ | ------------------- | ------------------- | -------------------------- |
| Insert in batches, rows/s            | 46,900 – 85,300     | 22,900 – 40,300     | 4 – 7 µs for each value    |
| Read all, rows/s                     | 655,500 – 1,040,000 | 55,100 – 84,700     | 4 – 6 µs for each value    |
| Find one row by email, median        | 0.18 – 1.38 ms      | 0.22 – 1.65 ms      | 0.04 – 0.27 ms             |
| Update one row by id, median         | 0.16 – 0.72 ms      | 0.18 – 0.81 ms      | 0.02 – 0.09 ms             |
| Load one row and `save()` it, median | 0.61 – 5.23 ms      | 0.70 – 6.30 ms      | 0.09 – 1.07 ms             |
| Table and indexes, per row           | 308 bytes           | 621 – 631 bytes     | 2.0 times                  |

| MySQL                                | Not encrypted     | 3 encrypted columns | Difference in the same run |
| ------------------------------------ | ----------------- | ------------------- | -------------------------- |
| Insert in batches, rows/s            | 18,600 – 47,700   | 10,500 – 25,700     | 6 – 14 µs for each value   |
| Read all, rows/s                     | 109,900 – 357,000 | 30,700 – 67,100     | 4 – 8 µs for each value    |
| Find one row by email, median        | 0.70 – 6.86 ms    | 0.76 – 6.98 ms      | 0.06 – 0.20 ms             |
| Update one row by id, median         | 0.75 – 5.79 ms    | 0.80 – 5.86 ms      | 0.03 – 0.07 ms             |
| Load one row and `save()` it, median | 8.54 – 21.07 ms   | 8.66 – 21.23 ms     | 0.12 – 0.54 ms             |
| Table and indexes, per row           | 364 bytes         | 600 – 609 bytes     | 1.6 – 1.7 times            |

| MariaDB                              | Not encrypted     | 3 encrypted columns | Difference in the same run |
| ------------------------------------ | ----------------- | ------------------- | -------------------------- |
| Insert in batches, rows/s            | 17,900 – 38,100   | 9,300 – 19,600      | 8 – 18 µs for each value   |
| Read all, rows/s                     | 119,000 – 245,100 | 35,400 – 57,300     | 4 – 7 µs for each value    |
| Find one row by email, median        | 1.51 – 4.81 ms    | 1.65 – 5.26 ms      | 0.13 – 0.45 ms             |
| Update one row by id, median         | 1.12 – 3.76 ms    | 1.17 – 3.98 ms      | 0.05 – 0.22 ms             |
| Load one row and `save()` it, median | 4.86 – 21.64 ms   | 5.06 – 22.66 ms     | 0.20 – 1.02 ms             |
| Table and indexes, per row           | 364 bytes         | 600 – 609 bytes     | 1.6 – 1.7 times            |

| SQLite in memory (better-sqlite3)    | Not encrypted       | 3 encrypted columns | Difference in the same run |
| ------------------------------------ | ------------------- | ------------------- | -------------------------- |
| Insert in batches, rows/s            | 100,500 – 162,900   | 29,800 – 51,300     | 4 – 8 µs for each value    |
| Read all, rows/s                     | 728,900 – 1,317,100 | 52,400 – 84,500     | 4 – 6 µs for each value    |
| Find one row by email, median        | 0.03 ms             | 0.05 – 0.06 ms      | 0.02 ms                    |
| Update one row by id, median         | 0.03 ms             | 0.06 ms             | 0.03 ms                    |
| Load one row and `save()` it, median | 0.12 – 0.13 ms      | 0.26 – 0.27 ms      | 0.13 – 0.14 ms             |

## What this means

- **Single queries** usually take 0.02 to 0.3 ms longer. `save()` after a load does more work, and took up to about 1 ms longer in the noisiest runs. With a database on another machine, the network often takes more than that.
- **Reading many rows** costs about 4 to 8 µs for each encrypted value. A list of 50 rows with three encrypted columns costs about 1 ms; 100,000 rows cost one to two and a half seconds, in which Node.js does nothing else. Select only the columns you need.
- **Writing in batches** costs about 4 to 8 µs for each value on PostgreSQL and SQLite, and 6 to 18 µs on MySQL and MariaDB. This includes the longer rows and the hash column, which the database calculates.
- **Rows are bigger**, here 1.6 to 2 times. The share is smaller for long texts and larger for short ones.

Not measured: an idle computer, the time to check statements on ordinary tables, tables with millions of rows, many connections at the same time, other packages.
