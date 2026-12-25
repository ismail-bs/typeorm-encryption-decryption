/**
 * Encrypted columns compared with the same table without encryption.
 *
 *   npm run bench                                       SQLite in the process
 *   TFE_DB=postgres TFE_DB_URL=postgres://… npm run bench     a server
 *
 * TFE_DB: better-sqlite3 (default), postgres, mysql or mariadb. It creates a
 * database "tfe_bench_…" on the server and drops it at the end. It touches no other.
 * Tables of 3 text columns (email, phone, note) and an id. Reads and writes in
 * bulk give the cost per row; single queries give the latency an application
 * sees. Run it on an idle computer, at least twice. Needs "npm run build".
 */
import 'reflect-metadata';
import { Column, DataSource, Entity, Index, PrimaryColumn } from 'typeorm';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';

const ROWS = 5000;
const BATCH = 500;
const SINGLE = 1000;
const WARM_UP = 300;
const ROUNDS = 7;

const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});
// Decorators as functions: this file is plain JavaScript.
class Plain {}
class Encrypted {}
for (const [entity, table] of [
  [Plain, 'bench_plain'],
  [Encrypted, 'bench_encrypted'],
]) {
  PrimaryColumn({ type: 'int' })(entity.prototype, 'id');
  Entity(table)(entity);
}
Column({ type: 'varchar', length: 200 })(Plain.prototype, 'email');
Index({ unique: true })(Plain.prototype, 'email');
enc.Column({ type: 'text', unique: true, normalize: false })(Encrypted.prototype, 'email');
for (const name of ['phone', 'note']) {
  Column({ type: 'text' })(Plain.prototype, name);
  enc.Column({ type: 'text' })(Encrypted.prototype, name);
}

const type = process.env.TFE_DB ?? 'better-sqlite3';
const isServer = type !== 'better-sqlite3';
const tls = type === 'mysql' ? { ssl: { rejectUnauthorized: false } } : {};
const url = isServer ? new URL(process.env.TFE_DB_URL) : undefined;
const name = `tfe_bench_${process.pid}`;
/** One statement in the database of the URL, where nothing else is changed. */
async function onServer(sql) {
  const admin = new DataSource({ type, url: process.env.TFE_DB_URL, ...tls });
  await admin.initialize();
  await admin.query(sql);
  await admin.destroy();
}
if (isServer) {
  await onServer(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
}
const source = enc.protect(
  new DataSource({
    type,
    ...(isServer ? { url: url.href } : { database: ':memory:' }),
    ...tls,
    entities: [Plain, Encrypted],
    synchronize: true,
  }),
);
await source.initialize();
const tables = { plain: source.getRepository(Plain), encrypted: source.getRepository(Encrypted) };
const makeRows = () =>
  Array.from({ length: ROWS }, (_, id) => ({
    id,
    email: `user${id}@example.com`,
    phone: `+44 20 0000 ${String(id).padStart(4, '0')}`,
    note: `note ${id} `.repeat(12),
  }));

const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
async function time(work) {
  const start = performance.now();
  await work();
  return performance.now() - start;
}
/**
 * Latency of one action at a time: median and 95th percentile in ms, for every
 * table. The tables take turns, so that warm-up and noise hit both alike; the
 * first actions are not counted.
 */
async function latency(work) {
  const all = Object.fromEntries(Object.keys(tables).map((name) => [name, []]));
  for (let i = -WARM_UP; i < SINGLE; i++) {
    for (const [name, repository] of Object.entries(tables)) {
      const took = await time(() => work(repository, ((i + WARM_UP) * 7919) % ROWS));
      if (i >= 0) all[name].push(took);
    }
  }
  return Object.fromEntries(
    Object.entries(all).map(([name, list]) => {
      list.sort((a, b) => a - b);
      return [name, { p50: list[SINGLE / 2], p95: list[Math.floor(SINGLE * 0.95)] }];
    }),
  );
}
/** Table and indexes, in bytes, as far as the database tells. */
async function size(table) {
  if (type === 'postgres') {
    const [row] = await source.query(`SELECT pg_total_relation_size('${table}') AS size`);
    return Number(row.size);
  }
  if (type === 'better-sqlite3') return NaN;
  await source.query(`ANALYZE TABLE ${table}`);
  const [row] = await source.query(
    'SELECT DATA_LENGTH + INDEX_LENGTH AS size FROM information_schema.TABLES ' +
      `WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}'`,
  );
  return Number(row.size);
}

const samples = { plain: { insert: [], read: [] }, encrypted: { insert: [], read: [] } };
// Both variants in every round, the order swapped, so that warm-up and noise
// hit both alike. The first round is not counted.
for (let round = 0; round <= ROUNDS; round++) {
  for (const name of round % 2 ? ['plain', 'encrypted'] : ['encrypted', 'plain']) {
    const repository = tables[name];
    await repository.clear();
    const rows = makeRows();
    const insert = await time(async () => {
      for (let i = 0; i < ROWS; i += BATCH) await repository.insert(rows.slice(i, i + BATCH));
    });
    const read = await time(() => repository.find());
    if (round > 0) {
      samples[name].insert.push(insert);
      samples[name].read.push(read);
    }
  }
}
const find = await latency((repository, i) =>
  repository.findOneBy({ email: `user${i}@example.com` }),
);
const update = await latency((repository, i) =>
  repository.update({ id: i }, { phone: `+44 ${i}` }),
);
const save = await latency(async (repository, i) => {
  const row = await repository.findOneByOrFail({ id: i });
  row.phone = `+45 ${i}`;
  await repository.save(row);
});
const result = {};
for (const name of Object.keys(tables)) {
  result[name] = {
    'insert rows/s': Math.round((ROWS / median(samples[name].insert)) * 1000),
    'read rows/s': Math.round((ROWS / median(samples[name].read)) * 1000),
    'find by email p50 ms': +find[name].p50.toFixed(3),
    'find by email p95 ms': +find[name].p95.toFixed(3),
    'update by id p50 ms': +update[name].p50.toFixed(3),
    'update by id p95 ms': +update[name].p95.toFixed(3),
    'load and save p50 ms': +save[name].p50.toFixed(3),
    'load and save p95 ms': +save[name].p95.toFixed(3),
    'table + indexes, bytes/row': Math.round((await size(`bench_${name}`)) / ROWS),
  };
}
// Turned, so that it fits in a terminal: one line per measurement.
console.table(
  Object.fromEntries(
    Object.keys(result.plain).map((key) => [
      key,
      { plain: result.plain[key], encrypted: result.encrypted[key] },
    ]),
  ),
);
await source.destroy();
if (isServer) await onServer(`DROP DATABASE ${name}`);
