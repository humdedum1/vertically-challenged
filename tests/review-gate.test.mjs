import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');
const skip = process.platform === 'win32';
const gate = fileURLToPath(new URL('../docs/agents/review-gate.sh', import.meta.url));

// Stub Git, npm and Vitest so the fixture needs no real refs or dependencies.
const fixture = String.raw`
make_bins() {
  (
    mkdir -p node_modules/.bin
    cd node_modules/.bin
    touch "$@"
    chmod +x "$@"
  )
}
if [[ -n $EXISTING_BINS ]]; then
  make_bins $EXISTING_BINS
fi
npm() {
  [[ $# == 1 && $1 == ci ]] || exit 93
  echo 'npm ci'
  [[ $INSTALL_STATUS == 0 ]] || return "$INSTALL_STATUS"
  make_bins vitest svelte-check biome
}
git() {
  [[ $* == 'merge-base HEAD origin/dev' ]] || exit 90
  [[ $BASE_STATUS == 0 ]] || return "$BASE_STATUS"
  echo fixture-base
}
npx() {
  [[ $1 == --no-install && $2 == vitest && $3 == run ]] || exit 91
  [[ -x node_modules/.bin/vitest ]] || exit 94
  local report="" mode=full arg
  while [[ $# -gt 0 ]]; do
    arg=$1
    shift
    case $arg in
      --outputFile.json=*) report=$(printf "%s" "$arg" | cut -d= -f2-) ;;
      --changed)
        [[ $* == 'fixture-base --passWithNoTests' ]] || exit 92
        mode=changed
        ;;
    esac
  done
  echo "Vitest: $mode"
  if [[ $mode == changed ]]; then
    [[ $CHANGED_STATUS == 0 ]] || return "$CHANGED_STATUS"
    printf '%s\n' "$CHANGED_REPORT" > "$report"
  else
    [[ $FULL_STATUS == 0 ]] || return "$FULL_STATUS"
    printf '%s\n' "$FULL_REPORT" > "$report"
  fi
}
source "$1"
`;

const passed = '{"success":true,"numPassedTests":2}';
const empty = '{"success":true,"numPassedTests":0}';

function runGate(overrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'review-gate-test-'));
  try {
    const result = spawnSync('bash', ['-c', fixture, 'fixture', gate], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        EXISTING_BINS: 'vitest svelte-check biome',
        INSTALL_STATUS: '0',
        BASE_STATUS: '0',
        CHANGED_STATUS: '0',
        CHANGED_REPORT: passed,
        FULL_STATUS: '0',
        FULL_REPORT: passed,
        ...overrides,
      },
    });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

const cases = [
  ['changed tests pass', 0, 0, passed, 0, passed, 0, ['changed']],
  ['empty selection', 0, 0, empty, 0, passed, 0, ['changed', 'full']],
  ['unreadable selection report', 0, 0, '', 0, passed, 0, ['changed', 'full']],
  ['changed tests fail', 0, 7, empty, 0, passed, 7, ['changed']],
  ['missing base', 1, 0, empty, 0, passed, 0, ['full']],
  ['full run fails', 0, 0, empty, 8, passed, 8, ['changed', 'full']],
  ['full run is empty', 0, 0, empty, 0, empty, 1, ['changed', 'full']],
];
for (const [
  name,
  baseStatus,
  changedStatus,
  changedReport,
  fullStatus,
  fullReport,
  status,
  runs,
] of cases) {
  test(name, { skip }, () => {
    const result = runGate({
      BASE_STATUS: String(baseStatus),
      CHANGED_STATUS: String(changedStatus),
      CHANGED_REPORT: changedReport,
      FULL_STATUS: String(fullStatus),
      FULL_REPORT: fullReport,
    });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(
      result.stdout.match(/^(npm ci|Vitest: (changed|full))$/gm),
      runs.map((run) => `Vitest: ${run}`),
    );
  });
}

test('installs dependencies before running tests when node_modules is missing', { skip }, () => {
  const result = runGate({ EXISTING_BINS: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'npm ci\nVitest: changed\n');
});

test('installs dependencies when a required gate binary is missing', { skip }, () => {
  const result = runGate({ EXISTING_BINS: 'vitest svelte-check' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'npm ci\nVitest: changed\n');
});

test('stops before running tests when npm ci fails', { skip }, () => {
  const result = runGate({ EXISTING_BINS: '', INSTALL_STATUS: '9' });
  assert.equal(result.status, 9, result.stderr);
  assert.equal(result.stdout, 'npm ci\n');
});
