#!/usr/bin/env bash
# npm audit of what users install: no runtime dependencies, and the typeorm
# peer. In a temporary folder without the dev dependencies: there npm would
# count typeorm as a dev tool and leave it out. Used by: prepublish-gates.sh,
# audit.yml.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
node -e '
  const p = require("./package.json");
  for (const key of ["devDependencies", "resolutions", "scripts"]) delete p[key];
  require("fs").writeFileSync(process.argv[1], JSON.stringify(p));
' "$dir/package.json"
cd "$dir"
npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null
grep -q '"node_modules/typeorm"' package-lock.json || { echo "typeorm is not in the audit"; exit 1; }
npm audit --audit-level=high
