import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { analyze } from '../.github/release/semver-analyze.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// main holds a tagged release commit that dev does not have, as after a semantic-release run.
function releasedRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'release-merge-'));
  roots.push(repo);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgsign=false',
        ...args,
      ],
      { cwd: repo, stdio: 'pipe' },
    );
  const commit = (message, file) => {
    writeFileSync(join(repo, file), message);
    git('add', file);
    git('commit', '-m', message);
  };
  git('init', '-b', 'main');
  commit('chore: start', 'start');
  git('branch', 'dev');
  commit('chore(release): 2.0.0 [skip ci]', 'version');
  git('tag', 'v2.0.0');
  git('switch', 'dev');
  commit('fix: one', 'one');
  commit('feat: two', 'two');
  git('switch', 'main');
  const impact = () => analyze({ repo, paths: [] }).commitImpact;
  return { repo, git, impact };
}

it('releases nothing when the release PR is squashed', () => {
  const { git, impact } = releasedRepo();
  git('merge', '--squash', 'dev');
  git('commit', '-m', 'chore(release): merge dev into main');
  expect(impact()).toBe('none');
});

it('reads the dev commits behind a merge commit, also after an earlier squash', () => {
  const { git, impact } = releasedRepo();
  git('merge', '--squash', 'dev');
  git('commit', '-m', 'chore(release): merge dev into main');
  git('merge', '--no-ff', '-m', 'Merge pull request #1 from owner/dev', 'dev');
  expect(impact()).toBe('minor');
});

// Runs the shell script of the workflow step itself, so a weakened or removed guard fails here.
it('lets only a merge commit pass the push guard of the release workflow', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/semantic-release.yml', import.meta.url),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const [, condition, guard] =
    workflow.match(
      /- name: Require a merge commit on the release branch\n +if: (.*)\n +run: \|\n((?: {10}.*\n)+)/,
    ) ?? [];
  expect(condition).toBe("github.event_name == 'push'");
  expect(guard).toBeDefined();
  const { repo, git } = releasedRepo();
  const run = () => execFileSync('bash', ['-e', '-c', guard], { cwd: repo, stdio: 'pipe' });
  expect(run).toThrow();
  git('merge', '--no-ff', '-m', 'Merge pull request #1 from owner/dev', 'dev');
  expect(run).not.toThrow();
});
