import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const gate = fileURLToPath(new URL('../docs/agents/review-gate.sh', import.meta.url));

// Stub Git and Vitest so each scenario can exercise the real gate without rewriting refs.
const fixture = String.raw`
git() {
  [[ $* == 'merge-base HEAD origin/dev' ]] || exit 90
  [[ $BASE_STATUS == 0 ]] || return "$BASE_STATUS"
  echo fixture-base
}
npx() {
  [[ $1 == --no-install && $2 == vitest && $3 == run ]] || exit 91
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

test.skipIf(process.platform === 'win32').each([
  ['changed tests pass', 0, 0, passed, 0, passed, 0, ['changed']],
  ['empty selection', 0, 0, empty, 0, passed, 0, ['changed', 'full']],
  ['unreadable selection report', 0, 0, '', 0, passed, 0, ['changed', 'full']],
  ['changed tests fail', 0, 7, empty, 0, passed, 7, ['changed']],
  ['missing base', 1, 0, empty, 0, passed, 0, ['full']],
  ['full run fails', 0, 0, empty, 8, passed, 8, ['changed', 'full']],
  ['full run is empty', 0, 0, empty, 0, empty, 1, ['changed', 'full']],
])(
  '%s',
  (_name, baseStatus, changedStatus, changedReport, fullStatus, fullReport, status, runs) => {
    const result = spawnSync('bash', ['-c', fixture, 'fixture', gate], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BASE_STATUS: String(baseStatus),
        CHANGED_STATUS: String(changedStatus),
        CHANGED_REPORT: changedReport,
        FULL_STATUS: String(fullStatus),
        FULL_REPORT: fullReport,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout.match(/^Vitest: (changed|full)$/gm)).toEqual(
      runs.map((run) => `Vitest: ${run}`),
    );
  },
);
