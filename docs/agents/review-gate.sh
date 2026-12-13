#!/usr/bin/env bash
set -eu

# Disposable review checkouts may not have dependencies for tests, check, or lint.
if [[ ! -x node_modules/.bin/vitest || ! -x node_modules/.bin/svelte-check || ! -x node_modules/.bin/biome ]]; then
  npm ci
fi

reports=$(mktemp -d)
trap 'find "$reports" -delete' EXIT

run_tests() {
  local report=$1
  shift
  npx --no-install vitest run --reporter=default --reporter=json --outputFile.json="$report" "$@"
}

has_passing_tests() {
  node -e '
    try {
      const { success, numPassedTests } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      if (success === true && Number.isSafeInteger(numPassedTests) && numPassedTests > 0) process.exit(0);
    } catch {
      // An unreadable report does not establish that tests ran.
    }
    process.exit(1);
  ' "$1"
}

if base=$(git merge-base HEAD origin/dev) && [[ -n $base ]]; then
  run_tests "$reports/changed.json" --changed "$base" --passWithNoTests
  if has_passing_tests "$reports/changed.json"; then
    exit 0
  fi
  echo 'Changed selection did not confirm any passing tests. Running the full suite.'
else
  echo 'Merge base with origin/dev unavailable. Running the full suite.'
fi

run_tests "$reports/full.json"
if ! has_passing_tests "$reports/full.json"; then
  echo 'Full suite did not confirm any passing tests.' >&2
  exit 1
fi
