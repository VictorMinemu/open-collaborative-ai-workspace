---
phase: 35-onboarding-stage-and-guided-tour
plan: "12"
subsystem: docs
status: complete
tags: [adr, agents-md, docs-guard, onboarding, tour, D-16, D-17, D-19, D-20, D-21, whatsapp]
requires:
  - "35-01: PUT /api/v1/me/tour and the person_preferences tour columns"
  - "35-02: useDirectChatLive / useDirectChatSend"
  - "35-05: the tour layer and the A2 spike result"
  - "35-16 / 35-17: endInterview, expireInterview, endInterviewForTest"
  - "35-18: the stage without skip, Exit to Team chat"
  - "35-19: the interview gate with D-20"
  - "35-24: the strip without Skip"
  - "35-25: voice first (voiceLead, dictation.available)"
  - "35-27: 409 interview_required, onboarding.skip_refused, first interview only"
provides:
  - "docs/adr/0144-onboarding-stage-and-guided-tour.md (ADR-0144, accepted, 15 decisions + Corrections to ADR-0145)"
  - "AGENTS.md: the Agent section row and the Messaging row carry the rules and the 0144 link, no new line"
  - "scripts/pos-decisions.test.mjs: the docs guard (ADR by slug, decisions, Status supersession, corrections, AGENTS rows, line budget)"
affects:
  - "35-15: may add the STATUS assertion to pos-decisions.test.mjs"
tech-stack:
  added: []
  patterns: ["docs guard finds the ADR by slug and scopes its numbered-decision check to the Decision section"]
key-files:
  created:
    - docs/adr/0144-onboarding-stage-and-guided-tour.md
    - scripts/pos-decisions.test.mjs
  modified:
    - AGENTS.md
decisions:
  - "ADR-0144 has 15 decisions, not 14: the coordinator added the locale (D-21) as its own decision"
  - "The no-skip rule is recorded as built in 35-27: refused only before any confirmed PROFILE.md, a /perfil re-run can still be ended, non-owners keep the 404, the decline stays"
  - "The six ADR-0145 corrections are a separate section, worded as decisions; ADR-0145, ADR-0146 and ADR-0062 are not edited"
  - "The 0144 link sits in two AGENTS rows (Agent section, Messaging), so grep -c prints 2, not the plan's 1"
metrics:
  duration: "~35 min"
  completed: 2026-12-29
actuals:
  tokens: 5300
  tasks: 2
  commits: 3
---

# Phase 35 Plan 12: ADR-0144, the AGENTS rows and the docs guard Summary

ADR-0144 (`docs/adr/0144-onboarding-stage-and-guided-tour.md`) is accepted. It records the stage, the shared hooks, the
unlabelled progress line, entry and Exit to Team chat, the completion moment, the tour (component, phone drawer with A2
held, step filter, server state and auto-start), the first-interview no-skip rule with its 409 and audit, the interview
gate, voice first, the owner's language and the seeded fixtures. It also carries the six coordinator corrections to
ADR-0145. AGENTS.md gains the rules inside two existing rows and stays at 197 lines. A new docs guard pins all of it.

## What was built

- **ADR-0144.** The Status line amends ADR-0146's entry (the hero opens the stage) and supersedes the owner's skip of a
  running first interview from ADR-0062 § 1, which ADR-0146 keeps. It states that ADR-0062, ADR-0145 and ADR-0146 are
  not changed. It has 15 numbered decisions:
  1. the route;
  2. one backend;
  3. one step;
  4. progress (option b, and why the enum was not chosen);
  5. entry and exit;
  6. completion;
  7. the tour component and A2;
  8. the steps;
  9. tour state, with no audit;
  10. auto-start;
  11. no owner skip (D-16, D-18, D-20);
  12. the gate (D-17, D-20);
  13. voice first (D-19, ADR-0052);
  14. locale (D-21, `onboardingLocaleFor`);
  15. fixtures.

  "Corrections to ADR-0145 (personal WhatsApp)" lists the six decisions: follow-up chats are the person's own work,
  `pushName` never replaces a contact name, removed drafts close their cards in the same transaction, the read notice
  always shows, `watch` with a WhatsApp `source` is refused (create and edit), and `sameAction` binds every field
  `hashInput` binds except proposal identity.
- **AGENTS.md.** Both changes go inside existing rows, with no new line:
  - "Agent section and agent chats" row: one clause covering the stage, voice first, progress and language; the
    owner's no-skip with 409 `interview_required`; Exit to Team chat; the gate; the `/perfil` re-run that never locks;
    the tour (`visibleNavItems`, `PUT /me/tour`, the auto-start rule); and fixtures only in the e2e DB. The row also
    gets the `[0144]` link.
  - "Messaging and mini apps" row: one sentence with the six corrections, plus the `[0144]` link.
- **`scripts/pos-decisions.test.mjs`** (6 tests):
  - It finds the ADR by slug and checks the title, Status, Date and the four headings.
  - Decisions 1 to 15, counted only inside `## Decision`.
  - The Status line: Supersedes, skip, Amends ADR-0146, and "not changed".
  - The real names: the hooks, the route, the tour endpoint, the refusal code and audit, `dictation.available`,
    `voiceLead`, the three fixture helpers, `onboardingLocaleFor` and `/chat`.
  - The first-interview-only wording, the re-run, the 404 and the decline. No line may match `/owner (can|may) skip/i`.
  - Six corrections, with their key names.
  - AGENTS.md is under 200 lines, both rows hold their key words and the link, and the link appears only on those two
    rows.

## TDD

- RED `46c6548a4`: the guard, with 6 of 6 tests failing (no ADR, no rows).
- After the ADR (`d54960c7d`), 5 of 6 passed. Only the AGENTS test failed.
- GREEN `47e6d6ee5`: AGENTS rows, 6 of 6 passing.

## Verification

- `node --test scripts/pos-decisions.test.mjs scripts/pwa-decisions.test.mjs scripts/wzc-decisions.test.mjs scripts/chmu-decisions.test.mjs scripts/keys-docs.test.mjs`:
  **24 tests, 24 passed**, 0 failed. Before the edit, the 4 existing guards were 18 of 18.
- `git diff --quiet HEAD -- docs/adr/0062-bootstrap-and-connect.md docs/adr/0146-proactive-onboarding.md docs/adr/0145-personal-whatsapp.md`:
  clean. No accepted ADR was edited.
- `wc -l < AGENTS.md`: **197**. Before the edit it was also 197, so the line count did not change. The coordinator's
  integration is at 198, so after the merge it stays at 198 (200 or fewer).
- `npx biome check scripts/pos-decisions.test.mjs`: clean.
- ADR number: 0144 is free on disk (0140–0143, 0145 and 0146 exist) and in `git log --all`.

## Not run

- `pnpm verify` and `pnpm guard` (coordinator rule: guard runs once at the end of the phase). No CI, push or PR.

## Deviations from Plan

1. **[Coordinator] The no-skip rule follows 35-27 and D-20, not the plan text.** The plan said the skip is refused in
   every case and that a `/perfil` restart locks the agent again. The ADR and the AGENTS row say what was built:
   - the 409 applies only before any confirmed `PROFILE.md`;
   - a re-run can be ended and never locks;
   - non-owners get the 404;
   - the decline stays.

   The plan's consequence that a re-run locks the agent again was dropped.
2. **[Coordinator] 15 decisions, not 14.** The locale (D-21) is decision 14, and the fixtures moved to 15. The guard
   pins 1 to 15.
3. **[Coordinator] A corrections section and a second AGENTS row.** The coordinator added the six ADR-0145 corrections.
   As a result, the Messaging row also gets a sentence and the 0144 link, and `grep -c onboarding-stage-and-guided-tour
   AGENTS.md` prints 2, not the plan's 1. The guard pins exactly those two rows.
4. **[Coordinator] Exit goes to Team chat (`/chat`), and AGENTS.md stays at 197.** The plan expected 199. The file is
   at 197 here, and nothing was added.
5. **Format.** The ADR follows ADR-0146's layout (the plan said "0142 format", which is a different ADR upstream).

## Known Stubs

None.

## Threat Flags

None. Docs and a node guard only. The ADR names no person and carries no personal data.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35:** "35-12 done: ADR-0144 (onboarding stage and guided tour; no owner skip of the first
  interview; corrections to ADR-0145) accepted, AGENTS.md rows updated in place (no new line), `scripts/pos-decisions.test.mjs`
  pins both."
- **Merge note:** the two AGENTS.md rows were edited in place (lines 40 and 74 here). If the integration branch also
  changed those rows, keep both texts in the same line. Doing so adds no line.

## Commits

- `46c6548a4` test(docs): failing guard for the onboarding stage ADR, its AGENTS rows and the line budget (35-12)
- `d54960c7d` docs(adr): ADR-0144 onboarding stage and guided tour; no owner skip of the first interview; corrections to ADR-0145 (35-12)
- `47e6d6ee5` docs: AGENTS.md carries the onboarding stage, the no-skip first interview, the tour and the WhatsApp corrections in its existing rows (35-12)

## Self-Check: PASSED

- FOUND: docs/adr/0144-onboarding-stage-and-guided-tour.md, scripts/pos-decisions.test.mjs, AGENTS.md (197 lines)
- FOUND commits: 46c6548a4, d54960c7d, 47e6d6ee5
