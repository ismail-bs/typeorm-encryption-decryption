/**
 * Runs the tests over Node.js x TypeORM x database.
 *
 *   node scripts/test-matrix.mjs                    everything, three runs at a time
 *   node scripts/test-matrix.mjs --only mysql       combinations whose name has "mysql"
 *                                                   (several: --only "mysql 9,sqljs")
 *   node scripts/test-matrix.mjs --list             print the combinations
 *
 * Needs Docker (one container per database version, data in memory, removed at
 * the end) and the Node.js versions below in nvm. The full product would be
 * mostly repetition, so: every database version with one Node.js version, and
 * every Node.js version with SQLite and one PostgreSQL.
 */
import { execFileSync, spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Name to image and port on this computer. */
const SERVERS = {
  'postgres 15': { image: 'postgres:15-alpine', port: 25715 },
  'postgres 16': { image: 'postgres:16', port: 25716 },
  'postgres 17': { image: 'postgres:17-alpine', port: 25717 },
  'postgres 18': { image: 'postgres:18', port: 25718 },
  'postgres 19': { image: 'postgres:19-alpine', port: 25719 },
  'mysql 8.0': { image: 'mysql:8.0', port: 25780 },
  'mysql 8.4': { image: 'mysql:8.4', port: 25784 },
  'mysql 9.7': { image: 'mysql:9.7', port: 25797 },
  'mariadb 10.11': { image: 'mariadb:10.11', port: 25811 },
  'mariadb 11.4': { image: 'mariadb:11.4', port: 25814 },
  'mariadb 11.8': { image: 'mariadb:11.8', port: 25818 },
  'mariadb 12.3': { image: 'mariadb:12.3', port: 25823 },
};
const NODES = ['20', '22', '24', '26'];
const TYPEORM = ['1', '03'];
const PARALLEL = 3;
// A run takes about 20 seconds. An endless loop in the code must not block the matrix.
const LIMIT_MS = 5 * 60_000;
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const root = join(import.meta.dirname, '..');

/** @type {{ node: string, typeorm: string, database: string }[]} */
const all = [];
for (const typeorm of TYPEORM) {
  // SQLite without a native module, which is built for one Node.js version only.
  for (const node of NODES) all.push({ node, typeorm, database: 'sqljs' });
  for (const node of NODES) {
    if (node !== '24') all.push({ node, typeorm, database: 'postgres 18' });
  }
  for (const database of Object.keys(SERVERS)) all.push({ node: '24', typeorm, database });
}
const label = ({ node, typeorm, database }) =>
  `node ${node} | typeorm ${{ '03': '0.3', 1: '1.x' }[typeorm]} | ${database}`;
const runs = all.filter((run) => only.split(',').some((part) => label(run).includes(part)));
if (args.includes('--list')) {
  for (const run of runs) console.log(label(run));
  process.exit(0);
}

const nvm = join(process.env.NVM_DIR ?? join(homedir(), '.nvm'), 'versions/node');
const compare = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const nodeBinary = (major) => {
  const found = readdirSync(nvm)
    .filter((name) => name.startsWith(`v${major}.`))
    .sort(compare)
    .pop();
  if (!found) throw new Error(`Node.js ${major} is not installed: nvm install ${major}`);
  return join(nvm, found, 'bin/node');
};

const container = (name) => `tfe-matrix-${process.pid}-${name.replace(' ', '-')}`;
const docker = (...rest) => execFileSync('docker', rest, { stdio: ['ignore', 'pipe', 'pipe'] });
const started = [];

/** Data folder, port, password setting and "is it ready" of each kind of server. */
function kind(name) {
  const [type, version] = name.split(' ');
  if (type === 'postgres') {
    return {
      data: Number(version) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data',
      port: 5432,
      password: 'POSTGRES_PASSWORD',
      // Over TCP: the server of the setup phase listens on the socket only.
      ready: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
      url: (port) => `postgres://postgres:test@127.0.0.1:${port}/postgres`,
    };
  }
  const isMaria = type === 'mariadb';
  return {
    data: '/var/lib/mysql',
    port: 3306,
    password: isMaria ? 'MARIADB_ROOT_PASSWORD' : 'MYSQL_ROOT_PASSWORD',
    ready: [isMaria ? 'mariadb' : 'mysql', '-h127.0.0.1', '-uroot', '-ptest', '-e', 'SELECT 1'],
    url: (port) => `${type}://root:test@127.0.0.1:${port}/mysql`,
  };
}

async function start(name) {
  const { data, port, password, ready } = kind(name);
  const publish = `127.0.0.1:${SERVERS[name].port}:${port}`;
  const options = ['--name', container(name), '--tmpfs', data, '-e', `${password}=test`];
  docker('run', '-d', '--rm', ...options, '-p', publish, SERVERS[name].image);
  started.push(container(name));
  for (let i = 0; i < 180; i++) {
    try {
      docker('exec', container(name), ...ready);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`${name} did not start`);
}

/** Process groups of the runs: a test runner has worker processes of its own. */
const running = new Set();
const stop = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It has ended already.
  }
};
const cleanUp = () => {
  for (const pid of running) stop(pid);
  for (const name of started.splice(0)) docker('stop', '-t', '1', name);
};
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanUp();
    process.exit(130);
  });
}

function test(run) {
  const [type] = run.database.split(' ');
  const env = { ...process.env, TFE_DB: type, NO_COLOR: '1' };
  env.TFE_TYPEORM = run.typeorm === '1' ? '' : run.typeorm;
  env.TFE_DB_URL = SERVERS[run.database] ? kind(run.database).url(SERVERS[run.database].port) : '';
  const vitest = join(root, 'node_modules/vitest/vitest.mjs');
  return new Promise((resolve) => {
    const child = spawn(nodeBinary(run.node), [vitest, 'run'], {
      cwd: root,
      env,
      detached: true, // a process group of its own, see stop()
    });
    running.add(child.pid);
    let output = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stop(child.pid);
    }, LIMIT_MS);
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child.pid);
      const result = /Tests +(.*)/.exec(output)?.[1] ?? 'no result';
      const summary = late ? `stopped after ${LIMIT_MS / 60_000} minutes` : result;
      const ok = code === 0 && !/failed/.test(summary);
      console.log(`${ok ? 'pass' : 'FAIL'}  ${label(run)}: ${summary}`);
      if (!ok)
        console.log(
          output
            .split('\n')
            .filter((l) => /FAIL|Error/.test(l))
            .slice(0, 12)
            .join('\n'),
        );
      resolve(ok);
    });
  });
}

// One group of servers after the other: all at once would need a lot of memory.
let failed = 0;
const groups = Map.groupBy
  ? Map.groupBy(runs, (run) => run.database.split(' ')[0])
  : new Map([['all', runs]]);
try {
  for (const group of groups.values()) {
    for (const database of new Set(group.map((run) => run.database))) {
      if (SERVERS[database]) await start(database);
    }
    const queue = [...group];
    const worker = async () => {
      for (let run = queue.shift(); run; run = queue.shift()) if (!(await test(run))) failed += 1;
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    cleanUp();
  }
} finally {
  cleanUp();
}
console.log(`${runs.length - failed} of ${runs.length} combinations pass`);
process.exitCode = failed > 0 ? 1 : 0;
