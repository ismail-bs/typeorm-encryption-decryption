// Tarball gate: asserts that `npm pack` ships exactly the intended files
// (an allowlist) and nothing that could leak secrets, tests or local paths.
// Run after `npm run build`. Exits non-zero on any violation.
import { execFileSync } from 'node:child_process';

const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  encoding: 'utf8',
});
const [{ files, size, unpackedSize }] = JSON.parse(output);
const paths = files.map((file) => file.path).sort();

const allowed = [
  /^package\.json$/,
  /^README\.md$/,
  /^LICENSE$/,
  /^CHANGELOG\.md$/,
  /^dist\/(index\.(js|mjs|d\.ts|d\.mts)|cli\.js)$/,
];
const forbidden = [
  /\.env/,
  /\.pem$/,
  /\.key$/,
  /\.map$/,
  /^test\//,
  /^src\//,
  /^docs\//,
  /fixtures/,
  /\.tgz$/,
];
const required = [
  'package.json',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'dist/index.js',
  'dist/index.mjs',
  'dist/index.d.ts',
  'dist/index.d.mts',
  'dist/cli.js',
];

const problems = [];
for (const path of paths) {
  if (forbidden.some((pattern) => pattern.test(path)))
    problems.push(`forbidden file in tarball: ${path}`);
  else if (!allowed.some((pattern) => pattern.test(path)))
    problems.push(`file not in the allowlist: ${path}`);
}
for (const path of required) {
  if (!paths.includes(path)) problems.push(`required file missing: ${path}`);
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`tarball ok: ${paths.length} files, ${size} bytes packed, ${unpackedSize} unpacked`);
