/**
 * Compiles test/types/types.ts against the built declarations, with TypeORM
 * 0.3 and 1.x, for ES modules and CommonJS. Run "npm run build" first.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const work = join(root, '.types-check');
rmSync(work, { recursive: true, force: true });
let failed = false;
for (const [version, folder] of [
  ['0.3', 'typeorm-v03'],
  ['1', 'typeorm'],
]) {
  // A project of its own, so the declarations resolve this version of TypeORM.
  const dir = join(work, version);
  const own = join(dir, 'node_modules/typeorm-encryption-decryption');
  mkdirSync(join(own, 'dist'), { recursive: true });
  copyFileSync(join(root, 'package.json'), join(own, 'package.json'));
  for (const file of ['index.js', 'index.mjs', 'index.d.ts', 'index.d.mts']) {
    copyFileSync(join(root, 'dist', file), join(own, 'dist', file));
  }
  symlinkSync(join(root, 'node_modules', folder), join(dir, 'node_modules/typeorm'), 'junction');
  writeFileSync(join(dir, 'package.json'), '{ "private": true }');
  for (const extension of ['mts', 'cts']) {
    copyFileSync(join(root, 'test/types/types.ts'), join(dir, `types.${extension}`));
  }
  const options = {
    ...{ module: 'nodenext', target: 'es2022', strict: true, noEmit: true },
    ...{ experimentalDecorators: true, emitDecoratorMetadata: true },
  };
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        ...options,
        skipLibCheck: true,
        preserveSymlinks: true,
        types: ['node'],
        typeRoots: [join(root, 'node_modules/@types')],
      },
      include: ['*.mts', '*.cts'],
    }),
  );
  try {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', dir], {
      encoding: 'utf8',
    });
    console.log(`types ok: TypeORM ${version} (import and require)`);
  } catch (error) {
    failed = true;
    console.error(`types FAIL: TypeORM ${version}\n${error.stdout}`);
  }
}
rmSync(work, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
