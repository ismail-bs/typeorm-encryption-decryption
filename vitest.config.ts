import { defineConfig } from 'vitest/config';

// TFE_TYPEORM=03 runs the same tests on TypeORM 0.3 (installed as typeorm-v03).
// TFE_DB and TFE_DB_URL choose the database; see test/support/connect.ts.
const name = process.env.TFE_TYPEORM ? `typeorm-v${process.env.TFE_TYPEORM}` : 'typeorm';
// One of the runs of scripts/coverage.sh, which measures them together.
const part = process.env.TFE_COVERAGE_PART;

export default defineConfig({
  resolve: {
    alias: name === 'typeorm' ? [] : [{ find: /^typeorm$/, replacement: name }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.spec.ts'],
    setupFiles: ['test/support/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: part ? [] : ['text', 'json', 'lcov'],
      reportsDirectory: `coverage/${part ? `part-${part}` : 'all'}`,
      // Release gate (docs/RELEASING.md): at least 90% everywhere.
      thresholds: part ? {} : { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
