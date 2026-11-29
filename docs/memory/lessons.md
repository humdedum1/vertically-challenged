# Vertically Challenged — Durable Lessons

Append-only log of non-obvious gotchas and architectural decisions (dated, <=3 bullets per entry).

## 2026-11-29 — Orca Worktree & Tracked Repo Skills
- `.gitignore` previously ignored all of `.agents/` and `.claude/*` (except `.claude/settings.json`), which would hide repo-scoped `/dod` and `/impeccable` skills across worktrees.
- `.gitignore` now allows `.agents/skills/` and `.claude/skills/` while continuing to ignore personal `.claude/settings.local.json` and local installer state.
- `orca.yaml` archive cleanup targets only `.output/chrome-mv3`, `.output/firefox-mv3`, and `.wxt` so `.output/chrome-mv3.pem` can never be touched accidentally.
