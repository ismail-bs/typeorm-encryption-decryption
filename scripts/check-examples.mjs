/**
 * Example gate: every file in examples/ runs, and every ts sample in README.md
 * and docs/ type-checks against the built package. A broken example fails the
 * release. Run "npm run build" first.
 *
 * A sample that does not import this package is a fragment: it gets the names
 * that the text around it talks about (PRELUDE). js samples are tested
 * elsewhere (test/golden.spec.ts), and examples/nestjs.ts by
 * scripts/runtimes.mjs, which installs NestJS.
 * Examples import the package by its own name: Node.js resolves that to this
 * repository through "exports", so they run against dist/ as a user's code does.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
let failed = 0;
const run = (label, command, args) => {
  try {
    const out = execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    console.log(`✔ ${label}${out.trim() ? `\n    ${out.trim().split('\n').join('\n    ')}` : ''}`);
  } catch (error) {
    failed++;
    console.error(`✘ ${label}\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
  }
};

const work = join(root, '.examples-check');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const docs = [
  'README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`),
];
// What fragments use without defining it: the entity of the quick start.
const PRELUDE = `
import { createEncryption, encryptionStatus, reencrypt } from 'typeorm-encryption-decryption';
import { Any, Brackets, Column, DataSource, Entity, Equal, In, Index, IsNull, Like, Not, PrimaryGeneratedColumn } from 'typeorm';
const enc = createEncryption({ keys: () => [], searchKey: () => '' });
@Entity('users')
class User {
  @PrimaryGeneratedColumn() id: number;
  @Column() name: string;
  @enc.Column({ unique: true }) email: string;
  @enc.Column({ nullable: true }) ssn: string | null;
}
const dataSource = new DataSource({ type: 'postgres', entities: [User] });
const users = dataSource.getRepository(User);
declare const email: string;
`;
// A sample can also show where `users` comes from.
const preludeFor = (code) =>
  code.includes('const users =') ? PRELUDE.replace(/const users = .*\n/, '') : PRELUDE;
// Not dependencies; the samples use only this much of them.
writeFileSync(
  join(work, 'others.d.ts'),
  `declare module '@aws-sdk/client-kms' {
  export class DecryptCommand { constructor(input: { CiphertextBlob: Uint8Array }); }
  export class KMSClient {
    constructor(config: object);
    send(command: DecryptCommand): Promise<{ Plaintext?: Uint8Array }>;
  }
}
declare module '@nestjs/typeorm' {
  import type { DataSource, DataSourceOptions } from 'typeorm';
  export const TypeOrmModule: {
    forRootAsync(options: {
      useFactory: () => DataSourceOptions & { autoLoadEntities?: boolean };
      dataSourceFactory: (options?: DataSourceOptions) => Promise<DataSource>;
    }): object;
  };
}
`,
);
let samples = 0;
for (const file of docs) {
  const text = readFileSync(join(root, file), 'utf8');
  for (const [index, [, code]] of [...text.matchAll(/```ts\n([\s\S]*?)```/g)].entries()) {
    const complete = /from 'typeorm-encryption-decryption'/.test(code);
    samples++;
    // Each sample is a module of its own; top-level await is allowed.
    writeFileSync(
      join(work, `${file.replace(/[/.]/g, '_')}_${index}.mts`),
      `${complete ? '' : preludeFor(code)}${code}\nexport {};\n`,
    );
  }
}
const examples = readdirSync(join(root, 'examples'))
  .filter((file) => file.endsWith('.ts') && file !== 'nestjs.ts')
  .sort();
for (const file of examples) copyFileSync(join(root, 'examples', file), join(work, file));
writeFileSync(
  join(work, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      ...{ rootDir: work, outDir: 'out', module: 'node16', moduleResolution: 'node16' },
      ...{ target: 'es2022', strict: true, skipLibCheck: true },
      // As in most TypeORM projects: "id: number;" without "!".
      strictPropertyInitialization: false,
      ...{ experimentalDecorators: true, emitDecoratorMetadata: true },
      ...{ types: ['node'], typeRoots: [join(root, 'node_modules/@types')] },
    },
    include: ['*.mts', '*.ts'],
  }),
);
run(`type-check ${samples} documentation samples and ${examples.length} examples`, 'npx', [
  'tsc',
  '-p',
  work,
]);
for (const file of examples) {
  run(`examples/${file}`, 'node', [join(work, 'out', file.replace(/\.ts$/, '.js'))]);
}
rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
