#!/usr/bin/env bash
# Runs all tests on TypeORM 0.3 and 1.x and measures the coverage of the runs
# together. Without a database server that is SQLite only. With TFE_PG_URL and
# TFE_MYSQL_URL (servers that are only for tests) also PostgreSQL and MySQL,
# which have code of their own. Fails if a test fails, or below the thresholds
# in vitest.config.ts.
set -uo pipefail
cd "$(dirname "$0")/.."

rm -rf coverage
failed=0
run() { # typeorm, database, url
  TFE_TYPEORM=$1 TFE_DB=$2 TFE_DB_URL=$3 TFE_COVERAGE_PART="$2-$1" npx vitest run --coverage \
    --reporter=default --reporter=blob --outputFile.blob="coverage/blob/$2-$1.json"
}
for version in "" 03; do
  pids=()
  run "$version" sqljs "" & pids+=($!)
  [[ -n "${TFE_PG_URL:-}" ]] && { run "$version" postgres "$TFE_PG_URL" & pids+=($!); }
  [[ -n "${TFE_MYSQL_URL:-}" ]] && { run "$version" mysql "$TFE_MYSQL_URL" & pids+=($!); }
  for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
done
[[ $failed == 0 ]] || { echo 'A test run failed.' >&2; exit 1; }

limits=()
if [[ -z "${TFE_PG_URL:-}" || -z "${TFE_MYSQL_URL:-}" ]]; then
  echo 'Without PostgreSQL and MySQL the code for them is not reached: the limit for branches is 85% here, 90% in CI.'
  limits=(--coverage.thresholds.branches=85)
fi
# With `run`: in a terminal vitest would watch, and then it cannot merge.
npx vitest run --merge-reports=coverage/blob --coverage ${limits[@]+"${limits[@]}"}
