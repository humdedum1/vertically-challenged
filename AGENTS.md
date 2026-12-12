# Vertically Challenged — AGENTS.md

Single source of truth for Claude Code, Codex, and Antigravity (`CLAUDE.md` and `GEMINI.md` defer here). On conflict with `CONTRIBUTING.md`, follow `CONTRIBUTING.md` and fix this file.

## Stack & Project Map
- **Type & stack:** Local-first, zero-telemetry Chrome 116 + Firefox 140 MV3 vertical-tabs extension (WXT 0.21, Svelte 5, TypeScript, Vite).
- **Layout:** `src/background/` (MV3 service worker), `src/sidepanel/` (Svelte 5 UI), `src/settings/` (schema & `migrate.ts`), `src/lib/` & `src/shared/` (pure logic), `tests/` (Vitest), `tests/e2e/` (Chrome Playwright), `tests/e2e-firefox/` (Firefox smoke), `bench/`, `wxt.config.ts`.
- **Canonical docs:** `CONTRIBUTING.md`, `PRODUCT.md`, `GLOSSARY.md`, `docs/agents/{domain.md,gates.env,issue-tracker.md,triage-labels.md}`, `docs/memory/INDEX.md`.

## Commands & Gates
- **Full local gate:** `just ci` (`.github/release/validate.sh`: `npm ci`, `npm run lint`, `npm run check`, `npm test`, `npm run build`, `npm run build:firefox`, `npx web-ext lint -s .output/firefox-mv3 --warnings-as-errors`).
- **Browser QA (run before PR):** `just qa` (`npm run test:e2e` + `npm run test:e2e:firefox`; set `FIREFOX_BIN` to skip Firefox 140 download).
- **Fast gate:** `GATE_FAST` runs `npm run check` and `npm run lint`. `GATE_REVIEW` runs Vitest against the merge base with `origin/dev` before those checks. It runs the full suite when the base is unavailable or the changed run cannot confirm any passing tests. Test failures fail the gate.
- **Benchmarks:** Run `npm run bench:pure` (`just bench`) before & after tab-rendering, virtual-list, search, or drag-and-drop changes and report both numbers.
- **UI verification:** Build, drive panel via `tests/e2e/harness.mjs` (or Orca embedded Chromium), and inspect narrow-width screenshots. Offset sticky Settings elements by `--preview-h`.

## Hard Rules & Platform Constraints
- **Chrome 116 + Firefox 140 MV3 parity:** Verify every `chrome.*`/`browser.*` call against both; provide a Firefox fallback or document Chrome-only (`sidePanel` vs `sidebar_action`).
- **Incognito separation (hard rule):** Incognito tabs and data must NEVER reach normal windows or sync.
- **Persisted data migrations (hard rule):** Any change to stored, synced, or backup shapes MUST bump `SETTINGS_VERSION`, `SYNC_VERSION`, or `FULL_VERSION`, add a preserving migration (`src/settings/migrate.ts` etc.), and add a migration test loading the old shape.
- **Gestures, injection & permissions:** `sidePanel.open` MUST run synchronously inside a user-gesture listener. Popup overlay injects from a user gesture via `activeTab` + `scripting` and falls back to a popup window in incognito and on restricted pages (`src/background/display.ts`). No install-time host permissions (remote backups request optional origin at runtime). Ask owner before adding/widening permissions or adding runtime dependencies (devDependencies allowed when needed).
- **Browser startup:** Side panel opening goes through a notification click. The popup window opens directly.
- **Tests & tooling:** Plan and agree scope before feature edits. New logic gets Vitest tests; bug fixes start with a failing test. Use the project Svelte MCP server (`.codex/config.toml` for Codex, `.mcp.json` for Claude Code) and the project-local [Impeccable playbooks](.agents/skills/impeccable/SKILL.md#setup) for UI design and audit. Read context directly by default. Running the Impeccable engine or enabling its download requires an explicit operator choice. Prefer `codebase-memory-mcp` (`search_graph`, `trace_path`, `get_architecture`) before broad scans.
- **Skill aliases:** If Git checks out `.claude/skills` aliases as plain files (`core.symlinks=false`), read `.agents/skills/dod/SKILL.md` or `.agents/skills/impeccable/SKILL.md` directly.
- **Scope & safety:** Stop and escalate after **3 failed fixes** or **>5 unexpected files**. Commit and push only when the user asks. Use 1Password (`op`) for secrets; never touch/commit/regenerate `.output/chrome-mv3.pem`; never use `rm -f` / `rm -rf`.

## Orca, Review & Merging
- **Orca owns worktrees and branches.** Remove worktrees via `orca worktree rm --run-hooks`.
- **Releases are CI-only (`semantic-release` on `main`):** Never tag, hand-bump versions, edit changelogs, or run release/store workflows. Never delete `dev` or push to `main`.
- **Release PRs (`dev` → `main`) are merged by the owner with "Create a merge commit"**, never squash or rebase: both drop the merge of `dev`, so the release run fails and nothing is released. Squash applies only to feature PRs into `dev`.
- **Branches & review:** Branch from `origin/dev`, use scoped Conventional Commits, and target `dev`. Use `review-dispatch` with the full PR head and base SHAs. Require one independent passing Review Attestation on the exact PR head. Prefer a different Model Family when available. Every path in `REVIEW_STRICT_PATHS` requires two distinct passing Review Slots on that head.
- **Landing:** Run `~/.local/bin/land <N>` after the required gates and reviews pass. Land reads `REVIEW=sonnet` and the strict paths from `docs/agents/gates.env`.
