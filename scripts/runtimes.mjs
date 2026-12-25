// Runtime and bundler test: installs the packed tarball into fresh projects and
// loads it through every tool users run it with. Each tool has its own way to
// mix ES modules and CommonJS, and removes code it thinks is unused: here that
// could be the guard itself. So each tool is run, not assumed.
//
//   node scripts/runtimes.mjs                       # packs this build first
//   node scripts/runtimes.mjs --from-registry 1.0.0 # a published version
//   node scripts/runtimes.mjs --only bun,webpack    # some targets
//   node scripts/runtimes.mjs --typeorm 0.3         # another TypeORM version
//   node scripts/runtimes.mjs --all                 # also the early-warning targets
//
// Needs no database server: TypeORM runs on SQLite in the process. Install scripts are disabled in the projects, so
// Bun and Deno run from their platform packages. Used by: ci.yml, canary.yml,
// release.yml, prepublish-gates.sh.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
// The real name of the folder: on Windows runners the temporary folder has a
// short name (RUNNER~1). Vite then sees one file under two names and bundles
// the package twice.
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'tfe-runtimes-'));

// Resolves with the output; rejects, with the start and end of it, on failure.
function run(cmd, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5 * 60 * 1000,
      // On Windows npm and npx are .cmd files, which only a shell can start.
      shell: process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx'),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', DENO_NO_UPDATE_CHECK: '1', ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(output);
      const lines = output.split('\n').map((line) => line.slice(0, 300));
      const shown = lines.length > 60 ? [...lines.slice(0, 20), '…', ...lines.slice(-40)] : lines;
      reject(new Error(`${cmd} ${args.join(' ')}\n${shown.join('\n')}`));
    });
  });
}

let spec;
if (option('--from-registry')) {
  spec = `typeorm-encryption-decryption@${option('--from-registry')}`;
} else {
  // npm packs a folder without its build too, and every target then fails
  // with "Cannot find module", which looks like a bug of the package.
  for (const file of ['index.js', 'index.mjs', 'index.d.ts']) {
    if (!existsSync(join(root, 'dist', file))) {
      console.error(`dist/${file} is missing: run "npm run build" first.`);
      process.exit(1);
    }
  }
  const packed = await run(
    'npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', work],
    root,
  );
  spec = join(work, packed.trim().split('\n').pop());
}

const typeorm = option('--typeorm') ?? '1';
// TypeORM 0.3 uses __dirname, so it cannot be part of a bundle of ES modules.
const isOld = typeorm.startsWith('0.');

// What every target loads: a table, a write, a read, a search, a refused
// query, and an unprotected data source. If the guard were missing, the search
// would find nothing. The database is SQLite in one JavaScript file, so that
// bundlers and runtimes need no native module.
// It is loaded past the bundler, as the drivers of real databases are.
const body = `
const initSqlJs = nodeModule.createRequire(process.cwd() + '/x.js')('sql.js/dist/sql-wasm-inline.js');
const enc = createEncryption({ keys: [{ id: 'k1', key: generateKey() }], searchKey: generateKey() });
class User {}
PrimaryGeneratedColumn()(User.prototype, 'id');
enc.Column({ type: 'text', unique: true })(User.prototype, 'email');
enc.Column({ type: 'number', nullable: true })(User.prototype, 'salary');
Entity('users')(User);
async function check() {
  const failed = [];
  const sent = [];
  const log = (sql, params) => sent.push(sql + JSON.stringify(params ?? []));
  const nothing = () => {};
  const logger = { logQuery: log, logQueryError: nothing, logQuerySlow: nothing, logSchemaBuild: nothing, logMigration: nothing, log: nothing };
  const options = { type: 'sqljs', driver: initSqlJs, entities: [User], synchronize: true, logging: true, logger };
  const source = await enc.protect(new DataSource(options)).initialize();
  const users = source.getRepository(User);
  await users.save({ email: 'ada@example.com', salary: 5 });
  await users.save({ email: 'bob@example.com' });
  const found = await users.findOneBy({ email: 'ada@example.com' });
  if (found?.email !== 'ada@example.com' || found.salary !== 5) failed.push('search');
  if (sent.some((text) => text.includes('ada@'))) failed.push('PLAINTEXT SENT');
  const isRefused = (code) => (error) => (error.code === code ? undefined : failed.push(code + ': ' + error.message));
  await users.findBy({ email: Like('ada%') }).then(() => failed.push('Like was not refused'), isRefused('ERR_TFE_UNSUPPORTED'));
  await users.insert({ email: 'ada@example.com' }).then(() => failed.push('a duplicate was not refused'), nothing);
  const status = await encryptionStatus(source, User);
  if (status.email.keys.k1 !== 2) failed.push('status');
  const unprotected = await new DataSource({ ...options, synchronize: false }).initialize();
  await unprotected.getRepository(User).insert({ email: 'x' }).then(() => failed.push('unprotected write'), isRefused('ERR_TFE_CONFIG'));
  if (failed.length) throw new Error('RUNTIME CHECK FAILED: ' + failed.join('; '));
  console.log('RUNTIME CHECK OK');
  return 'ok';
}
`;
const imports = [
  ['typeorm-encryption-decryption', '{ createEncryption, encryptionStatus, generateKey }'],
  ['typeorm', '{ DataSource, Entity, Like, PrimaryGeneratedColumn }'],
  ['node:module', 'nodeModule'],
];
const app = {
  'esm.mjs': `import 'reflect-metadata';\n${imports.map(([from, names]) => `import ${names} from '${from}';`).join('\n')}\n${body}export { check };\n`,
  'cjs.cjs': `require('reflect-metadata');\n${imports.map(([from, names]) => `const ${names} = require('${from}');`).join('\n')}\n${body}module.exports = { check };\n`,
  'main.mjs': `import { check } from './esm.mjs';\nexport default await check();\n`,
  // For CommonJS output, which has no top-level await.
  'entry.mjs': `import { check } from './esm.mjs';\ncheck().catch((error) => { console.error(error); process.exit(1); });\n`,
  'cjs-main.cjs': `require('./cjs.cjs').check().catch((error) => { console.error(error); process.exit(1); });\n`,
};

// examples/nestjs.ts, compiled as the command line tool of NestJS does it.
const nestApp = {
  'app.ts': readFileSync(join(root, 'examples/nestjs.ts'), 'utf8'),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      ...{ module: 'commonjs', moduleResolution: 'node10' },
      ...{ target: 'es2022', outDir: 'out', strict: true, skipLibCheck: true, rootDir: '.' },
      ...{ experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true },
      types: ['node'],
    },
    files: ['app.ts'],
  }),
  '.swcrc': JSON.stringify({
    jsc: {
      parser: { syntax: 'typescript', decorators: true },
      transform: { legacyDecorator: true, decoratorMetadata: true },
      target: 'es2022',
    },
    module: { type: 'commonjs' },
  }),
};
const nest = (major, typescript) => ({
  deps: [
    ...[`@nestjs/common@${major}`, `@nestjs/core@${major}`, '@nestjs/typeorm@latest', 'rxjs@7'],
    ...[`typescript@${typescript}`, '@types/node@22', '@swc/core@1', '@swc/cli@0'],
  ],
  files: nestApp,
  run: async (dir) => {
    await run('npx', ['tsc', '-p', '.'], dir);
    expectOk(await run('node', ['out/app.js'], dir));
    await run('npx', ['swc', 'app.ts', '-o', 'swc.cjs'], dir);
    expectOk(await run('node', ['swc.cjs'], dir));
  },
});

const bundle = (config) =>
  `module.exports = { mode: 'production', target: 'node', entry: './entry.mjs', output: { path: __dirname + '/out', filename: 'out.cjs' }${config} };\n`;

const nextApp = {
  'app/layout.tsx':
    'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n',
  'app/page.tsx':
    "// @ts-ignore plain JavaScript\nimport ok from '../main.mjs';\nexport default function Page() { return <p>{ok}</p>; }\n",
  'app/api/check/route.ts':
    "// @ts-ignore plain JavaScript\nimport ok from '../../../main.mjs';\nexport async function GET() { return new Response(ok); }\n",
};
const nextDeps = (major, react) => [
  `next@${major}`,
  `react@${react}`,
  `react-dom@${react}`,
  'typescript@5',
  `@types/react@${react}`,
  '@types/node@22',
];

// The binary of a tool that ships one package per platform.
function platformBinary(dir, scope, prefix, file) {
  const base = join(dir, 'node_modules', scope);
  for (const name of existsSync(base) ? readdirSync(base) : []) {
    const path = join(base, name, file);
    if (name.startsWith(prefix) && existsSync(path)) return path;
  }
  throw new Error(`no ${scope}/${prefix}* binary was installed for this platform`);
}
const bun = (dir) => platformBinary(dir, '@oven', 'bun-', 'bin/bun');
const deno = (dir) => platformBinary(dir, '@deno', '', 'deno');
const expectOk = (output) => {
  if (!/RUNTIME CHECK OK|nestjs example ok/.test(output))
    throw new Error(`the check did not run\n${output}`);
};

const targets = {
  node: { run: async (dir) => expectOk(await run('node', ['main.mjs'], dir)) },
  'node-require': { run: async (dir) => expectOk(await run('node', ['cjs-main.cjs'], dir)) },
  // Both builds in one process: a library that uses require() in an ES module.
  mixed: {
    files: {
      'mixed.mjs': `import 'reflect-metadata';
import { createRequire } from 'node:module';
import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';
import initSqlJs from 'sql.js/dist/sql-wasm-inline.js';
const other = createRequire(import.meta.url)('typeorm-encryption-decryption');
if (other.createEncryption === createEncryption) throw new Error('only one build was loaded');
const enc = createEncryption({ keys: [{ id: 'k1', key: generateKey() }], searchKey: generateKey() });
class User {}
PrimaryGeneratedColumn()(User.prototype, 'id');
enc.Column({ type: 'text', searchable: true })(User.prototype, 'email');
Entity('users')(User);
const second = other.createEncryption({ keys: [{ id: 'k1', key: generateKey() }] });
const source = await second.protect(new DataSource({ type: 'sqljs', driver: initSqlJs, entities: [User], synchronize: true })).initialize();
await source.getRepository(User).save({ email: 'ada' });
await enc.protect(source).getRepository(User).findOneByOrFail({ email: 'ada' });
const { reencrypt, encryptionStatus } = await import('typeorm-encryption-decryption');
const status = await encryptionStatus(source, User);
if ((await reencrypt(source, User)).scanned !== 1 || status.email.keys.k1 !== 1) throw new Error('failed');
console.log('RUNTIME CHECK OK');
`,
    },
    run: async (dir) => expectOk(await run('node', ['mixed.mjs'], dir)),
  },
  nest12: nest(12, 5),
  nest11: nest(11, 5),
  nest10: nest(10, 5),
  tsx: {
    deps: ['tsx@4'],
    run: async (dir) => expectOk(await run('npx', ['tsx', 'main.mjs'], dir)),
  },
  bun: { deps: ['bun@1'], run: async (dir) => expectOk(await run(bun(dir), ['main.mjs'], dir)) },
  'bun-build': {
    deps: ['bun@1'],
    run: async (dir) => {
      const args = ['build', 'entry.mjs', '--target=node', '--minify'];
      await run(bun(dir), [...args, '--outfile=out/out.mjs'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  deno: {
    // Another version for the day on which a new one is broken on npm.
    deps: [`deno@${process.env.DENO_VERSION ?? 2}`],
    run: async (dir) =>
      expectOk(await run(deno(dir), ['run', '-A', '--node-modules-dir=manual', 'main.mjs'], dir)),
  },
  webpack: {
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle(', optimization: { minimize: false }') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  // Early warning only: webpack 5.114 replaced Terser with a minifier of its
  // own that gives two variables one name in some code. 5.113 works.
  'webpack-minified': {
    early: true,
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rspack: {
    deps: ['@rspack/core@2', '@rspack/cli@2'],
    files: { 'rspack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['rspack', 'build'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rollup: {
    deps: ['rollup@4', '@rollup/plugin-node-resolve@16', '@rollup/plugin-commonjs@28'],
    files: {
      'rollup.config.mjs': `import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
export default { input: 'main.mjs', output: { file: 'out/out.mjs', format: 'es' }, plugins: [resolve(), commonjs()] };
`,
    },
    run: async (dir) => {
      await run('npx', ['rollup', '-c'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  'vite-ssr': {
    deps: ['vite@7'],
    files: {
      'vite.config.mjs': `export default { build: { ssr: 'main.mjs', outDir: 'out' }, ssr: { noExternal: true, external: ${isOld ? "['typeorm']" : '[]'} } };\n`,
    },
    run: async (dir) => {
      await run('npx', ['vite', 'build'], dir);
      expectOk(await run('node', ['out/main.mjs'], dir));
    },
  },
  esbuild: {
    deps: ['esbuild@0'],
    run: async (dir) => {
      // TypeORM is CommonJS and needs require(), which ES modules do not have.
      const banner =
        "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
      const args = ['entry.mjs', '--bundle', '--platform=node', '--minify', '--tree-shaking=true'];
      await run('npx', ['esbuild', ...args, '--format=cjs', '--outfile=out/out.cjs'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
      const outside = isOld ? ['--external:typeorm'] : [];
      await run(
        'npx',
        ['esbuild', ...args, ...outside, '--format=esm', '--outfile=out/out.mjs', banner],
        dir,
      );
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  jest: {
    deps: ['jest@30'],
    files: {
      'esm.test.mjs':
        "import { check } from './esm.mjs';\ntest('loads', async () => expect(await check()).toBe('ok'));\n",
      'cjs.test.cjs':
        "test('loads', async () => expect(await require('./cjs.cjs').check()).toBe('ok'));\n",
    },
    run: async (dir) =>
      await run('npx', ['jest', '--testMatch', '**/*.test.?js'], dir, {
        NODE_OPTIONS: '--experimental-vm-modules',
      }),
  },
  vitest: {
    deps: ['vitest@4'],
    files: {
      'app.test.mjs':
        "import { expect, test } from 'vitest';\nimport ok from './main.mjs';\ntest('loads', () => expect(ok).toBe('ok'));\n",
      'inline.config.mjs':
        "export default { test: { server: { deps: { inline: ['typeorm-encryption-decryption'] } } } };\n",
    },
    run: async (dir) => {
      await run('npx', ['vitest', 'run'], dir);
      await run('npx', ['vitest', 'run', '-c', 'inline.config.mjs'], dir);
    },
  },
  // Next.js 14 has Turbopack only in `next dev`; its build uses webpack.
  next14: {
    deps: nextDeps(14, 18),
    files: nextApp,
    run: async (dir) => run('npx', ['next', 'build'], dir),
  },
  next15: {
    deps: nextDeps(15, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build', '--turbopack'], dir);
      await run('npx', ['next', 'build'], dir);
    },
  },
  next16: {
    deps: nextDeps(16, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build'], dir);
      await run('npx', ['next', 'build', '--webpack'], dir);
    },
  },
};

const all = process.argv.includes('--all');
const names =
  option('--only')?.split(',') ??
  Object.keys(targets).filter((name) => all || !targets[name].early);
for (const name of names) {
  if (!targets[name]) {
    throw new Error(`Unknown target "${name}": ${Object.keys(targets).join(', ')}`);
  }
}

async function test(name) {
  const target = targets[name];
  const dir = join(work, name);
  const files = { 'package.json': '{ "private": true }\n', ...app, ...target.files };
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), code);
  }
  // --legacy-peer-deps: npm's resolver crashes on Vitest's optional peers
  // ("Cannot read properties of null (reading 'edgesOut')").
  const install = ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'];
  await run(
    'npm',
    [
      ...install,
      `typeorm@${typeorm}`,
      'reflect-metadata@0.2',
      'sql.js@1',
      spec,
      ...(target.deps ?? []),
    ],
    dir,
  );
  await target.run(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

// A few at a time: each target is an install and a build of its own.
const failures = [];
const queue = [...names];
async function worker() {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const started = Date.now();
    try {
      await test(name);
      console.log(`✔ ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
    } catch (error) {
      failures.push(name);
      console.error(`✘ ${name}\n${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(3, availableParallelism()) }, worker));
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
console.log(
  failures.length
    ? `failed: ${failures.join(', ')}`
    : `all ${names.length} runtimes and bundlers load the package (TypeORM ${typeorm}, node ${process.version})`,
);
process.exit(failures.length ? 1 : 0);
