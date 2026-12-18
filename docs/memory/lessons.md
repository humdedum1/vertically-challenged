# Vertically Challenged — Durable Lessons

Append-only log of non-obvious gotchas and architectural decisions (dated, <=3 bullets per entry).

## 2026-11-29 — T3 Code Worktree & Tracked Repo Skills
- `.gitignore` previously ignored all of `.agents/` and `.claude/*` (except `.claude/settings.json`), which would hide repo-scoped `/dod` and `/impeccable` skills across worktrees.
- `.gitignore` now allows `.agents/skills/` and `.claude/skills/` while continuing to ignore personal `.claude/settings.local.json` and local installer state.
- T3 Code removes private build output with the worktree and removes shared links with the checkout. Keep the CRX signing key outside disposable worktrees. Avoid archive hooks that descend into shared paths such as `.output`.
