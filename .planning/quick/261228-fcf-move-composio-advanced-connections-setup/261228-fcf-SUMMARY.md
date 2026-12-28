---
phase: quick-261228-fcf
plan: 01
status: complete
subsystem: web/connectors
tags: [composio, advanced-connections, settings, mcp-servers, copy, mobile]
requires: []
provides:
  - "Advanced connections admin card as the last section of Settings › MCP servers"
  - "ADVANCED_SETTINGS_HREF = /settings/mcp-servers#advanced (web)"
  - "Forward of old /settings/connections#advanced links"
affects:
  - apps/web (settings, notices, approvals inbox)
  - apps/mobile (notice destination, allowlisted hash path)
  - packages/contracts (CONNECT_COPY en + es)
  - e2e spec, docs/INSTALL.md
tech-stack:
  added: []
  patterns:
    - "Page static-render test with mocked sections to prove section order"
key-files:
  created:
    - apps/web/app/(app)/settings/mcp-servers/page.test.tsx
  modified:
    - apps/web/components/connectors/advanced-connections-settings.tsx
    - apps/web/components/connectors/advanced-connections-settings.test.tsx
    - apps/web/app/(app)/settings/mcp-servers/page.tsx
    - apps/web/components/connectors/connections-page.tsx
    - apps/web/lib/advanced-queries.ts
    - packages/contracts/src/connect-copy.ts
    - packages/contracts/src/connect-copy.test.ts
    - apps/web/lib/notice-queries.ts
    - apps/web/lib/notice-advanced-link.test.ts
    - apps/web/components/agent/approvals/approval-item.tsx
    - apps/web/components/agent/approvals/approvals-page.test.tsx
    - apps/mobile/src/notice-actions.ts
    - apps/mobile/src/notice-actions.test.ts
    - apps/mobile/src/navigation.ts
    - apps/mobile/src/navigation.test.ts
    - e2e/tests/advanced-connections.spec.ts
    - docs/INSTALL.md
decisions:
  - "The advanced connections card gates on mcp.manage AND the Bots module being on (same visibility as before in Connections)"
  - "Old /settings/connections#advanced links are forwarded client-side to the fixed ADVANCED_SETTINGS_HREF; the mobile allowlist now refuses the old path (fail closed)"
  - "INSTALL.md keeps the Composio incident sentence (operator doc); only the UI copy drops it"
metrics:
  duration: "~60 min"
  completed: 2026-12-28
actuals:
  tokens: 8000
  tasks: 3
  commits: 8
---

# Quick 261228-fcf: Move Composio advanced connections setup to Settings › MCP servers Summary

The company-wide Composio "advanced connections" setup now lives as a large, prominent admin card at the bottom of
Settings › MCP servers (`mcp.manage`, Bots module on), is gone from Settings › Connections (old `#advanced` links
forward), the en + es copy no longer mentions the May 2026 incident, and every notice, inbox fallback and mobile
link opens `/settings/mcp-servers#advanced`.

## Tasks

| Task | Name | Commits |
| ---- | ---- | ------- |
| 1 | Advanced connections render last on Settings › MCP servers, not in Connections (tracer) | 2e8099a22 |
| 2 | Prominent card and copy without the incident sentence | 550b9967a, 405a95f2a, cae639402 |
| 3 | Retarget old links, e2e spec, docs | 0b9a1757d, c10f020be, aaeeb461d, 6117cae1a |

## What changed

- `mcp-servers/page.tsx` renders `AdvancedConnectionsSettings` after `ExternalMcpSettings`; a new static-render test
  proves the order servers → external → advanced (advanced exactly once).
- `advanced-connections-settings.tsx`: `useCan("mcp.manage")` + `useModule("bots") === "on"` gate; card with
  `KeyRound` icon tile, `text-lg sm:text-xl` heading, lead line (`advanced_settings_lead`), toned `Badge` status
  (success / warning / secondary, `role="status"`), disclosure box, emphasised waiting count, key field on the page
  background, footer hint as a complete sentence; no self-link, no `next/link`. Scroll to `#advanced` happens once,
  after the section's status query settles. Width `max-w-4xl` like the rest of the page.
- `connections-page.tsx`: section removed; `#advanced` forwards with `router.replace(ADVANCED_SETTINGS_HREF)`.
- Copy (en + es): disclosure shortened, `advanced_settings_it` = "...Add it in the list above." / "...Añádela en la
  lista de arriba.", new `advanced_settings_lead`; no forbidden connect words.
- Web notice link and approvals fallback use `ADVANCED_SETTINGS_HREF`; mobile uses the literal and its allowlist swaps
  one path (old one now throws). e2e spec asserts the forward, then keeps the existing checks. INSTALL.md points to
  the bottom of Settings → MCP servers (admins only).

## Verification

- Task 1 focused: `advanced-connections-settings`, `mcp-servers/page.test`, `connections-settings` — 3 files, 30 tests
  passed; RED confirmed first (3 failures for the right reasons). Web typecheck passed.
- Task 2 focused: `connect-copy.test`, `advanced-connections-settings`, `mcp-servers/page.test`,
  `advanced-connections-card` — 4 files, 27 tests passed; RED confirmed first (5 failures).
- Task 3 focused: `notice-advanced-link`, `approvals-page`, mobile `navigation`/`notice-actions` plus every `notice*`
  test — 37 files, 372 tests passed; RED confirmed first (4 failures). `pnpm typecheck:e2e` passed.
- Mobile-width fix: 2 files, 6 tests passed.
- `pnpm lint` passed (0 errors; pre-existing warnings/infos only).
- `pnpm verify` (cached): first run on a fresh worktree was cold (2650 files, 2595 s). Lint, typecheck and guard
  passed, but 6 tests in 5 files this task never touched failed, mostly on timeouts under load (local-runtime
  folder-export and git, API install-script, work-session launch-review, memory-growth dispatch). A second cached
  `pnpm verify` on the exact final tree passed: lint ok, typecheck ok, guard ok, test ok (105 ran including those 5
  files, 2545 reused).
- Visual: rendered the card's static markup (en + es; on, needs_key, unavailable) with the app's compiled Tailwind CSS
  and screenshotted it at 375 px and 1100 px with Playwright's Chromium: no horizontal overflow at either width. The
  first render showed long status badges squeezing the heading at 375 px; fixed (title block `flex-[1_1_16rem]`, the
  badge wraps below on phones) in cae639402.
- E2E suite not run (spec updated only); no CI started; nothing pushed.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] Long status badge squeezed the card heading on phones**
- **Found during:** Task 2 visual check at 375 px
- **Issue:** with `flex-1` the title block never forced a wrap, so "Needs a new key" / "Not available on this
  server" shrank the heading and lead to a narrow column and clipped the title.
- **Fix:** title block uses `flex-[1_1_16rem]`, so the badge wraps onto its own line on narrow screens.
- **Files modified:** apps/web/components/connectors/advanced-connections-settings.tsx
- **Commit:** cae639402

**2. [Rule 2 - Accessibility] `aria-labelledby` on the section** pointing at the heading id (`advanced-title`), so the
landmark has a name. Part of 405a95f2a.

## Known Stubs

None.

## Threat Flags

None. No API, permission, RLS or schema change; the redirect target is a fixed constant; the mobile allowlist swapped
one literal and still fails closed.

## Self-Check: PASSED

- FOUND: apps/web/app/(app)/settings/mcp-servers/page.test.tsx
- FOUND commits: 2e8099a22, 550b9967a, 405a95f2a, 0b9a1757d, c10f020be, aaeeb461d, cae639402, 6117cae1a
