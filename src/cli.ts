#!/usr/bin/env node
/**
 * Command-line helper: `npx typeorm-encryption-decryption generate-key`.
 *
 * Responsibility: print new random keys. Depends on: `node:crypto`. Used by:
 * the `bin` entry of package.json; nothing imports it.
 *
 * Security: keys go to standard output only, so they can be piped into a
 * secret manager; advice goes to standard error. Nothing is written to disk.
 */
import { randomBytes } from 'node:crypto';

const USAGE = `Usage: typeorm-encryption-decryption generate-key [--count n] [--format base64|hex]

Prints new random 32-byte keys, one per line. Use one for "keys" (encryption)
and a different one for "searchKey" (search).
`;

interface Output {
  write(text: string): unknown;
  isTTY?: boolean;
}

/**
 * Runs the command line (without `node` and the script). Returns the exit
 * code: 0 on success, 2 for a usage error.
 */
export function run(argv: string[], stdout: Output, stderr: Output): number {
  const [command, ...rest] = argv;
  if (command === undefined || ['--help', '-h', 'help'].includes(command)) {
    stdout.write(USAGE);
    return 0;
  }
  const fail = (message: string): number => {
    stderr.write(`${message}\n\n${USAGE}`);
    return 2;
  };
  if (command !== 'generate-key') return fail(`Unknown command "${command}".`);
  let count = 1;
  let format: 'base64' | 'hex' = 'base64';
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index], rest[index + 1]];
    if (option === '--count') {
      count = Number(value);
      if (!Number.isInteger(count) || count < 1 || count > 100) {
        return fail('"--count" must be a whole number from 1 to 100.');
      }
    } else if (option === '--format') {
      if (value !== 'base64' && value !== 'hex') {
        return fail('"--format" must be "base64" or "hex".');
      }
      format = value;
    } else {
      return fail(`Unknown option "${option}".`);
    }
  }
  for (let index = 0; index < count; index++) {
    stdout.write(`${randomBytes(32).toString(format)}\n`);
  }
  if (stderr.isTTY) {
    stderr.write(
      'Store keys in a secret manager or an environment variable, never in code. Back them up apart from the database: without them the data cannot be read.\n',
    );
  }
  return 0;
}

/* v8 ignore next 3 -- the entry point; tested by running the built file */
if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), process.stdout, process.stderr);
}
