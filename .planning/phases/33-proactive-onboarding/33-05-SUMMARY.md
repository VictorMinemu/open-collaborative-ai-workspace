---
phase: 33-proactive-onboarding
plan: "05"
subsystem: docs
tags: [adr, onboarding, agents-md]
status: complete
requires: []
provides:
  - "ADR-0142: the decision record of Phase 33 (supersedes parts of ADR-0062 § 1 and § 2)"
  - "AGENTS.md 'Agent section and agent chats' row: PROFILE.md 6 KiB, ten sections, link to ADR-0142"
affects: [33-11]
tech-stack:
  added: []
  patterns: ["supersede-by-link: new ADR names the replaced lines, accepted ADR untouched"]
key-files:
  created:
    - docs/adr/0142-proactive-onboarding.md
  modified:
    - AGENTS.md
decisions:
  - "ADR number 0142 confirmed free at execution (0141 taken on a parallel branch, 0139 reserved elsewhere); no renumbering needed"
metrics:
  duration: "~6 min"
  completed: 2026-12-28
actuals:
  tokens: 2700
  tasks: 2
  commits: 3
---

# Phase 33 Plan 05: ADR-0142 and the AGENTS.md row Summary

ADR-0142 records the one-tap entry screen, the CSS fog, interview v2 with the consented read under unchanged taint
rules, the ten-section 6 KiB profile, the 12 KiB `person_context` and the 14/60 limits, superseding exactly those parts
of ADR-0062 § 1 and § 2 by link; the AGENTS.md row now says 6 KiB and ten sections.

## Tasks

| Task | Name | Commit | Files |
| ---- | ---- | ------ | ----- |
| 1 | ADR-0142 Proactive onboarding | 40a7801ba | docs/adr/0142-proactive-onboarding.md |
| 2 | AGENTS.md row says 6 KiB and ten sections | ccce94acc | AGENTS.md |

## Verification

- Task 1 verify: file exists, Supersedes link to `0062-bootstrap-and-connect.md`, Context / Decision / Consequences
  headings, `git diff --quiet HEAD -- docs/adr/0062-bootstrap-and-connect.md` passes (ADR-0062 untouched).
  Numbers (6,144, 12 KiB, maxQuestions, maxTurns) and the three headings (People you work with, How you write, When I
  reach out) present.
- Task 2 verify: new wording and link present, `git diff --numstat` = 1 insertion / 1 deletion, AGENTS.md stays at 199
  lines, no "(4 KiB" mention left in the row.

## Deviations from Plan

None - plan executed exactly as written. The ADR number re-check (`git log --all -- 'docs/adr/014[123]-*'`, `ls
docs/adr`) found only ADR-0141 on the parallel branch, so 0142 stands and plan 11's STATUS entry needs no change.

## Threat Flags

None. Documentation only; no names, secrets or private evidence in the ADR (the research's personal example was left
out).

## Self-Check: PASSED

- FOUND: docs/adr/0142-proactive-onboarding.md
- FOUND: 40a7801ba, ccce94acc
