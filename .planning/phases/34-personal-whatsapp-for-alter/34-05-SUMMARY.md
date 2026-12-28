---
phase: 34-personal-whatsapp-for-alter
plan: "05"
subsystem: docs
status: complete
tags: [adr, agents-md, messaging, whatsapp, docs-guard]
requires: []
provides:
  - "ADR-0143 personal WhatsApp (docs/adr/0143-personal-whatsapp.md), eleven numbered decisions"
  - "AGENTS.md Messaging and mini apps row with messaging.personal, whatsapp.send and the ADR link"
  - "docs/MESSAGING.md ## Personal WhatsApp operator section"
  - "scripts/pwa-decisions.test.mjs docs guard (plan 21 adds the STATUS assertion)"
affects: [34-21, every later 34 plan that cites the ADR slug]
tech-stack:
  added: []
  patterns: ["ADR found by slug in its docs guard (wzc pattern)"]
key-files:
  created:
    - docs/adr/0143-personal-whatsapp.md
    - scripts/pwa-decisions.test.mjs
  modified:
    - AGENTS.md
    - docs/MESSAGING.md
decisions:
  - "ADR number 0143 confirmed free on every local branch (0141 on a parallel branch, 0142 Phase 33)"
  - "Linking by QR or pairing code is in the ADR (orchestrator decision), overriding the research's QR-only Open Question 7"
  - "Personal links skip per-batch key audit and prune receipts via app.prune_messaging_key_receipts; org links unchanged"
metrics:
  duration: "~15 min"
  completed: 2026-12-28
actuals:
  tokens: 4900
  tasks: 2
  commits: 3
---

# Phase 34 Plan 05: ADR-0143, AGENTS row, MESSAGING.md and decisions guard Summary

Accepted ADR-0143 records personal WhatsApp as a personal mode of the 07.34 worker beside an unchanged ADR-0070
(switch off by default, `messaging.personal`, owner-only storage, numbers and QRs never kept, on-demand windows under
`OCW_MESSAGING_PERSONAL_MAX_LIVE`, two owner-only tools, `whatsapp.send` approval, follow-ups as automations,
conditional onboarding step 8, fixed risk copy); AGENTS.md carries the rule in its existing row at 199 lines; the
operator guide gains a Personal WhatsApp section; a node docs guard pins all of it.

## Tasks

| Task | Name | Commit | Files |
| ---- | ---- | ------ | ----- |
| 1 | ADR personal WhatsApp | c9ec17aab | docs/adr/0143-personal-whatsapp.md |
| 2 | AGENTS row, MESSAGING.md section and the docs guard | 0d93beb8d | AGENTS.md, docs/MESSAGING.md, scripts/pwa-decisions.test.mjs |

## Verification

- `node --test scripts/pwa-decisions.test.mjs scripts/wzc-decisions.test.mjs scripts/chmu-decisions.test.mjs scripts/keys-docs.test.mjs`: 17 pass, 0 fail.
- `node --test infra/messaging/runbook.test.mjs` (reads MESSAGING.md): 2 pass.
- RED observed first: the guard failed on the AGENTS row and the MESSAGING section before those edits.
- `wc -l < AGENTS.md` = 199; `grep messaging.personal AGENTS.md` matches only line 76 (the Messaging and mini apps row).
- `grep -n "never stored" docs/adr/0143-personal-whatsapp.md` shows the phone number and QR rule (lines 43-44).
- `git diff --name-only` over both commits under `docs/adr` lists only the new file; ADR-0070 untouched.
- `biome check scripts/pwa-decisions.test.mjs` clean (formatter applied).
- No phone number, JID or real person's name in any edited doc (placeholder `•••• 123` only).

## Deviations from Plan

None in substance. Process note: the guard test (RED) and the doc edits (GREEN) were committed together in task 2's
single commit rather than a separate `test(...)` commit; the RED failure was observed and is recorded above.

## TDD Gate Compliance

Task 2 (`tdd="true"`): RED run failed 3 of 6 guard tests before the AGENTS/MESSAGING edits (one assertion regex was
corrected for the `.md` link before the edits), GREEN 6 of 6 after. No separate RED commit (see above).

## Known Stubs

None.

## Self-Check: PASSED

- FOUND: docs/adr/0143-personal-whatsapp.md
- FOUND: scripts/pwa-decisions.test.mjs
- FOUND: c9ec17aab
- FOUND: 0d93beb8d
