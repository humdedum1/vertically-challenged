import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const gate = fileURLToPath(new URL('../docs/agents/review-gate.sh', import.meta.url));

// Stub Git and Vitest so each scenario can exercise the real gate without rewriting refs.
const fixture = String.raw`
git() {
  case "$*" in
    'merge-base HEAD origin/dev')
      [[ $BASE_STATUS == 0 ]] || return "$BASE_STATUS"
      printf '%s\n' "$BASE"
      ;;
    'diff --quiet fixture-base -- docs/agents/review-gate.sh')
      return "$GATE_DIFF_STATUS"
      ;;
    *) return 90 ;;
  esac
}
npx() {
  [[ $1 == --no-install && $2 == vitest && $3 == run ]] || exit 91
  local report="" mode=full json_reporter=0 arg
  while [[ $# -gt 0 ]]; do
    arg=$1
    shift
    case $arg in
      --reporter=json) json_reporter=1 ;;
      --outputFile.json=*) report=$(printf "%s" "$arg" | cut -d= -f2-) ;;
      --changed)
        [[ $* == 'fixture-base --passWithNoTests' ]] || exit 92
        mode=changed
        ;;
    esac
  done
  [[ $json_reporter == 1 && -n $report ]] || exit 93
  echo "Vitest: $mode"
  if [[ $mode == changed ]]; then
    if [[ $CHANGED_REPORT != missing ]]; then
      printf '%s\n' "$CHANGED_REPORT" > "$report"
    fi
    return "$CHANGED_STATUS"
  else
    if [[ $FULL_REPORT != missing ]]; then
      printf '%s\n' "$FULL_REPORT" > "$report"
    fi
    return "$FULL_STATUS"
  fi
}
source "$1"
`;

const passed = '{"success":true,"numPassedTests":2}';
const empty = '{"success":true,"numPassedTests":0}';

const unsuccessful = '{"success":false,"numPassedTests":2}';

test.skipIf(process.platform === 'win32').each([
  ['changed tests pass', 0, 0, passed, 0, passed, 0, ['changed']],
  ['gate changes alongside other tested code', 0, 0, passed, 0, passed, 0, ['full'], 1],
  ['empty merge base', 0, 0, passed, 0, passed, 0, ['full'], 0, ''],
  ['missing selection report', 0, 0, 'missing', 0, passed, 0, ['changed', 'full']],
  ['unsuccessful selection', 0, 0, unsuccessful, 0, passed, 0, ['changed', 'full']],
  ['missing full report', 1, 0, passed, 0, 'missing', 1, ['full']],
  ['unsuccessful full report', 1, 0, passed, 0, unsuccessful, 1, ['full']],
  ['empty selection', 0, 0, empty, 0, passed, 0, ['changed', 'full']],
  ['unreadable selection report', 0, 0, '', 0, passed, 0, ['changed', 'full']],
  ['changed tests fail', 0, 7, empty, 0, passed, 7, ['changed']],
  ['missing base', 1, 0, empty, 0, passed, 0, ['full']],
  ['full run fails', 0, 0, empty, 8, passed, 8, ['changed', 'full']],
  ['full run is empty', 0, 0, empty, 0, empty, 1, ['changed', 'full']],
])(
  '%s',
  (
    _name,
    baseStatus,
    changedStatus,
    changedReport,
    fullStatus,
    fullReport,
    status,
    runs,
    gateDiffStatus = 0,
    base = 'fixture-base',
  ) => {
    const temp = mkdtempSync(join(tmpdir(), 'review gate '));
    try {
      writeFileSync(join(temp, 'other-report.json'), passed);
      const result = spawnSync('bash', ['-c', fixture, 'fixture', gate], {
        encoding: 'utf8',
        env: {
          ...process.env,
          TMPDIR: temp,
          BASE: base,
          BASE_STATUS: String(baseStatus),
          GATE_DIFF_STATUS: String(gateDiffStatus),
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
      expect(readdirSync(temp)).toEqual(['other-report.json']);
    } finally {
      rmSync(temp, { recursive: true });
    }
  },
);
