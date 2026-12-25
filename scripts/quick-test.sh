#!/usr/bin/env bash
# Runs the tests on SQLite with TypeORM 0.3 and 1.x at the same time.
# Arguments go to vitest.
set -u
cd "$(dirname "$0")/.."
out=$(mktemp -d)
pids=()
for v in 03 1; do
  TFE_TYPEORM=${v#1} npx vitest run "$@" >"$out/$v" 2>&1 &
  pids+=($!)
done
status=0
for pid in "${pids[@]}"; do wait "$pid" || status=1; done
for v in 03 1; do
  echo "== TypeORM $v"
  grep -E "^ +(Tests|Test Files) |FAIL|Error: " "$out/$v" | sort -u | cut -c1-260
done
rm -r "$out"
exit $status
