---
phase: 35-onboarding-stage-and-guided-tour
plan: "21"
subsystem: e2e
status: complete
tags: [e2e, onboarding, fixtures, D-16]
requires:
  - "35-16: e2e/support/interview-seed.ts endInterview; freshPersonalBot ends the interview by default"
provides:
  - "connect, bot-capability, connector, memory-growth and personal-WhatsApp fixtures that reach a normal agent without the owner's interview skip"
  - "support/memory-growth.ts and support/personal-whatsapp.ts no longer import skipInterview from support/skills (plan 26 can delete it once its own files stop)"
affects: [35-26, 35-27]
tech-stack:
  added: []
  patterns:
    - "D-16 fixtures rule: drop the skip when the agent comes from a shared creation helper; else endInterview(agentId) and assert it reads skipped"
key-files:
  created: []
  modified:
    - e2e/support/connect.ts
    - e2e/tests/bot-capabilities.spec.ts
    - e2e/tests/bot-connector-account.spec.ts
    - e2e/tests/bot-limits.spec.ts
    - e2e/tests/connector-find.spec.ts
    - e2e/tests/connector-proposals.spec.ts
    - e2e/support/memory-growth.ts
    - e2e/support/personal-whatsapp.ts
    - e2e/tests/connect-by-talking.spec.ts
    - e2e/tests/connect-shared.spec.ts
decisions:
  - "Each replaced skip keeps an assertion: endInterview(...) must read skipped; connector-find reads the owner's GET /onboarding and still expects skipped"
  - "personal-whatsapp keeps its own endInterview although 35-22 made personalBot end the interview: the call is idempotent (an ended row reads skipped) and works in either order"
  - "Connect card text: only the three reviewed, message-hosted 'me' cards gain the private_reads sentence; the unreviewed public-list case (connect-shared:774) keeps the short line, as connect-card.tsx renders"
metrics:
  duration: "~4 h wall clock (mostly waiting for the shared e2e lock and one pause)"
  completed: "2026-12-29"
actuals:
  tokens: 2600
  tasks: 2
  commits: 3
---

# Phase 35 Plan 21: Connector, bot, growth and WhatsApp fixtures without the owner skip Summary

The eight fixture files now reach a normal agent without the owner's interview skip, as D-16 requires. Agents from the
shared helpers simply lost the skip, and direct creates plus `freshInterviewAgent` call `endInterview`. The coordinator
asked for one more change, and I made it: the stale connect-card assertions now expect the card's current text.

## What changed

- **`support/connect.ts`** (`freshConnectAgent`): skip deleted; `freshPersonalBot` already ended the interview.
- **`bot-capabilities`, `bot-limits`:** the spec-local `skipInterview` helpers are gone. The direct create is followed
  by `expect(await endInterview(id)).toBe("skipped")`.
- **`bot-connector-account`:** keeps `freshInterviewAgent`, then calls `endInterview(nova.id)` where it used to skip.
- **`connector-find`:** skip deleted. The `skipped` check is kept by reading the owner's `GET /agents/<id>/onboarding`.
- **`connector-proposals`:** skip deleted (`waitBotReady` kept).
- **`support/memory-growth.ts`:** the `skipInterview` import and call are gone. They did nothing, because
  `freshPersonalBot` had already ended the interview.
- **`support/personal-whatsapp.ts`:** `skipInterview` from `support/skills` is replaced by `endInterview` from
  `support/interview-seed`. The spec has no interview step, so no case needs a running interview.
- **Connect card text (coordinator point 3):** since 2a36b0a07 (Dec 23) `connect-card.tsx` and `connect-secret.tsx`
  add `". " + private_reads` to a reviewed "me" card in a message. `connect-by-talking:103`, `connect-shared:585` and
  `:854` now expect `audience_me + ". " + private_reads`. This is a text update only.

Acceptance greps: `action: "skip"|skipInterview` prints 0 in all eight files. No `skipInterview` import from `./skills`
is left in memory-growth.ts or personal-whatsapp.ts.

## Verification

- `pnpm typecheck:e2e`: clean. `npx biome check` on the 10 files: clean.
- **Task 1 tracer** (connect-shared, connect-by-talking, advanced-connections, connectors-api, work-zone-connectors,
  connect-manage; desktop + mobile): **43 passed, 6 failed**. All 6 failures were the connect-card text described
  above (connect-by-talking:58, connect-shared:552 and :820, each on both projects). That text is not tied to the
  interview.
- **Task 2, ordinary stack** (bot-capabilities, bot-connector-account, bot-limits, connector-find, connector-proposals
  and the six memory-growth specs; desktop + mobile, 31.7 min): **41 passed, 36 failed, 6 did not run**.
  - Passed in both projects: connector-find 8/8, connector-proposals 2/2, bot-limits 1/1, bot-capabilities:237,
    memory-growth-meter.
  - Desktop also passed memory-growth-files, memory-growth-patterns 8/8, memory-growth-skills 5/5,
    memory-growth-night:355 and memory-growth-work "archive".
  - The failures are in Deferred Issues. None of them comes from this plan.
- **Rerun on a fresh stack** (connect-by-talking, connect-shared, bot-connector-account; desktop + mobile, with
  `DEBUG=pw:api`): **19 passed, 4 failed, 4 did not run**.
  - The three updated text assertions pass in both projects.
  - The 4 failures: bot-connector-account:342 on desktop and mobile (its 2 serial follow-ups on each project did not
    run), and two connect-shared mobile cases (below).
- **personal-whatsapp on the messaging profile** (block 47, `ocw-msg-47`, setup 1/1): **0/2**. Every step passes up
  to the last one in both projects, including the agent's link card in the DM after the interview ended. The last step
  then fails (below).

## Deviations from Plan

1. **[Coordinator request] The connect-card assertions** in connect-by-talking and connect-shared (files outside this
   plan's list) now expect the current text. Commit 986a63fc0.
2. **[Rule 1] bot-limits:** the `APIRequestContext` import became unused when its local skip helper went. Removed.

## Deferred Issues

None of these is caused by this plan. The old skip route only adds an audit row and an `onboarding.updated` event to
what `endInterview` writes, and no failing path reads either.

- **bot-connector-account.spec.ts:342 (5-min timeout, the one 35-16 reported).** `DEBUG=pw:api` shows the hang.
  `openHoldedSheet` opens the team bot Finanzas's sheet. There it clicks `tool-source` filtered by the text "Holded" →
  `tool-source-details`, a click with no timeout. That row never appears, so the click waits until the 300 s test
  timeout.
  - Nova (the agent whose interview this plan touches) plays no part in that step.
  - Likely causes: the Finanzas Tools list, changed by 676090a01 (collapsed MCP lists) or d8eb4ca02 (paginated
    connector discovery), no longer shows Holded as a source with Details. Or Holded is not granted to Finanzas any
    more.
  - For the owner of bot-connector-account and the bot Tools section.
- **bot-capabilities.spec.ts:129 (both projects):** the expected `[turn tools: …]` list predates `ocw_skill_find`.
  Commit 36b418921 (07.45-18) offers it on every private owner turn of a personal agent whose owner holds `skill.use`.
  The turn policy does not read the onboarding audit or events, so this plan's change cannot alter the list. The list
  needs updating from a real reply. I could not do that here because the run deletes its outputs.
- **memory-growth (desktop: night:37, night:74, work save/reopen/publish/revoked/candidate/role; mobile: nearly
  all):** this plan's only change to memory-growth.ts removed a skip call that did nothing (`freshPersonalBot` had
  already ended the interview). The errors do not involve the interview:
  - focus on the "Weekly journal" heading;
  - nightly review `calls` 2 instead of 3;
  - Work Zone sessions `host_offline`;
  - on mobile, reviews `deferred` with 0 calls, and one sign-in that failed with "[Better Auth]: Failed to create
    session".
  - This looks like state the desktop project leaves in the shared database, plus a loaded machine.
  - Not rerun mobile-only (machine pressure). For the owner of memory-growth.
- **connect-shared mobile:552 (line 619) and :735 (line 754).** "Ask an admin" leaves the card in `failed`. A Tasks
  server from the desktop pass is still listed. Both are state left by the desktop pass in the shared database. In the
  tracer run they were hidden behind the old text failure at line 585, which now passes.
- **personal-whatsapp.spec.ts:320 (both projects):** on the WhatsApp page picker, `Save (1)` is not found after
  unchecking "Fixture chat". The copy (`picker.save: "Save ({n})"`) and the messaging web code have not changed since
  34-21, when the spec passed. Since 35-22 (358d0260c), `personalBot` ends the interview itself, so this plan's line
  does nothing here, and so did the old skip. For the owner of personal WhatsApp (and 35-22).

## Not run

- `pnpm verify`, `pnpm guard` (coordinator rules: focused checks only; guard once at the end of the phase).
- A mobile-only rerun of the memory-growth specs.
- No CI, push or PR.

## Proposed text for the coordinator

None. This plan changes only e2e fixtures and assertions.

## Threat surface

No new surface. `endInterview` writes only through `asSuperuser`, which refuses every database except `ocw_e2e` and
the CI loopback. Both the ordinary and messaging runs point it at `ocw_e2e`. No route, flag, policy or approval gate
changed.

## Self-Check: PASSED

- FOUND commits: 22e3cba35 (Task 1), 17afc1212 (Task 2), 986a63fc0 (connect text)
- All 10 modified files exist; acceptance greps print 0
- My stacks (`ocw-msg-47`, `ocw-msg-47-storage`) are down with their volumes and networks. My setup file, run logs
  and e2e log directories are deleted.
