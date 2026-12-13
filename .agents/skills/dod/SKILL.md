---
name: dod
description: Vertically Challenged Definition of Done — live diff audit, Biome/svelte-check/Vitest/WXT/web-ext gates, E2E/Firefox parity, migration & incognito checks, and cross-model review.
---

# `/dod` — Vertically Challenged Definition of Done

Run every applicable check and report exact commands + exit codes (evidence before assertions).

## 1. Diff, Scope & Hard-Rule Audit
1. `git status -sb` and `git diff --stat origin/dev...HEAD`
2. Verify base branch is `dev`, Conventional Commits with scopes are used, no stray debug logs/secrets/`.pem` files exist, and no unapproved manifest permissions or runtime dependencies were added.
3. Verify hard rules on touched code:
   - **Chrome 116 + Firefox 140 MV3 parity** (fallback or documented Chrome-only for every `chrome.*`/`browser.*` API).
   - **Incognito separation** (no incognito tab/data leak to normal windows or sync).
   - **Persisted data migrations** (`SETTINGS_VERSION` / `SYNC_VERSION` / `FULL_VERSION` bumped + migration + old-shape test if any stored/synced/backup schema changed).
   - **User-gesture constraint** (`sidePanel.open` stays synchronous inside user-gesture listeners).

## 2. Deterministic Checks
- **Always run (or run `just ci`):**
  1. `npm run lint` (Biome)
  2. `npm run check` (`svelte-check`, warnings fail)
  3. `npm test` (Vitest)
  4. `npm run build && npm run build:firefox && npx web-ext lint -s .output/firefox-mv3 --warnings-as-errors`
- **Browser QA (before PR / when `src/sidepanel/`, `src/background/`, Firefox code, or manifest changed):**
  - `npm run test:e2e` and `npm run test:e2e:firefox` (or `just qa`).
- **UI & performance checks:**
  - UI changes: use the [Impeccable audit playbook](../impeccable/SKILL.md#setup) and inspect narrow-width screenshots via `tests/e2e/harness.mjs` (or Orca embedded Chromium). Read project context directly unless the operator explicitly chooses to run the engine. Ask before enabling a first-run download.
  - Rendering/virtual-list/search/DnD changes: run `npm run bench:pure` before and after and report both numbers.
- **Structural / duplication check on changed `src/` files:**
  - `ast-grep` / `jscpd` where applicable (e.g., check no stray `any` or duplicated migration/bridge logic).

## 3. Memory & Review
- Append non-obvious gotchas to `docs/memory/lessons.md`.
- Use `review-dispatch` with the full PR head and base SHAs. Require one independent passing Review Attestation on the exact PR head. Prefer a different Model Family when available.
- Require two distinct passing Review Slots on that head for strict paths. Check `REVIEW_STRICT_PATHS` in `docs/agents/gates.env` and include the manifest, configuration, and permission globs (`*manifest*`, `wxt.config.*`, `*permissions*`) and persisted-data paths (`src/settings/schema.ts`, `src/settings/migrate.ts`, `src/shared/sync.ts`, `src/backup/snapshot.ts`).
- Land into `dev` via `~/.local/bin/land <N>` after the required gates and reviews pass.
