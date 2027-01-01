# Vertically Challenged — Repo Memory Index

Durable repository-specific architecture pointers and invariants (distinct from global Holographic memory; search this project’s historical facts with `~/.local/bin/odd-recall "search terms"` from the checkout when available).

## Key Entrypoints & Docs
- Contributing, checks & release policy: `CONTRIBUTING.md`, `PRODUCT.md`, `SECURITY.md`
- Gate policy: `docs/agents/gates.env`
- Local gates & validation: `justfile`, `.github/release/validate.sh`, `wxt.config.ts`
- Core subsystems:
  - `src/background/` — MV3 service worker, display/fallback routing (`display.ts`), pins, sync
  - `src/sidepanel/` — Svelte 5 vertical tab panel & settings UI
  - `src/settings/` — schema (`schema.ts`) & migrations (`migrate.ts`)
  - `src/shared/` & `src/lib/` — protocol, pure logic, sync/backup helpers

## Core Invariants
- Chrome 116 + Firefox 140 MV3 parity (`sidePanel` vs `sidebar_action`); zero telemetry, local-first.
- Incognito tabs and data NEVER leak to normal windows or sync.
- Persisted data changes MUST bump `SETTINGS_VERSION`/`SYNC_VERSION`/`FULL_VERSION`, add a migration, and add an old-shape migration test.
- `sidePanel.open` MUST be called synchronously inside a user-gesture listener; no install-time host permissions.
- Releases are cut solely by `semantic-release` on `main`; `.output/chrome-mv3.pem` is never committed or regenerated.

## Durable Lessons
- See [lessons.md](lessons.md).
