// Prints the CHANGELOG.md section of one version, for the GitHub Release.
//   node scripts/release-notes.mjs 2.0.0
import { readFileSync } from 'node:fs';

const version = process.argv[2] ?? '';
// Only a version number (2.0.0, 2.0.0-next.1): the text becomes part of a
// regular expression below, so anything else is refused, and every special
// character is escaped (not only the dots).
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Not a version number: ${JSON.stringify(version)}`);
  process.exit(1);
}
const escaped = version.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const text = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const start = text.search(new RegExp(`^## \\[?${escaped}\\]?\\b`, 'm'));
if (start === -1) {
  console.error(`CHANGELOG.md has no section for ${version}`);
  process.exit(1);
}
const rest = text.slice(start);
const next = rest.slice(3).search(/^## /m);
console.log((next === -1 ? rest : rest.slice(0, next + 3)).trim());
