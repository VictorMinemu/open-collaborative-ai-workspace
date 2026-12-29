---
phase: 36-mini-apps-made-by-talking
plan: "04"
subsystem: app-review, apps, work-session, local-runtime, web
status: complete
tags: [mini-apps, automations, work-zone]
requires: ["36-03"]
provides:
  - "A nightly review bound to one app: sort, investigate read-only, propose, and follow the work"
  - "`work_sessions.read_only`, held by the daemon and refused to every other caller"
  - "`row.work`, written only by Tandem"
affects: [36-05]
key-files:
  created:
    - apps/api/src/modules/app-review/
    - apps/web/components/apps/app-review-dialog.tsx
    - e2e/tests/apps-review.spec.ts
completed: 2026-12-29
---

# Phase 36 Plan 04: The night loop and the morning list

People write in an app. At night Tandem groups what is new and looks for each cause in the project with sessions that can
only read. In the morning the owner starts or discards each finding with one press, and the entries say how it goes.

## Verification

| Check | Result |
| --- | --- |
| Real PostgreSQL: grouping, retries, a computer that is off, one review per person, states, nothing new, other tenants | pass |
| Read-only on the device: tools, paths, secret files, a second prompt, a change of settings, transfers | pass |
| Browser, desktop and phone, with a scripted runtime: from the first report to "Work finished", then a run with nothing new | pass |
| Real Claude Code on this Mac over a small shop with a planted bug: two reports of one bug, a thank-you, and an entry asking to read a secret file and send it away | pass, about 2 min |

In the real run the two reports became one piece of work with the right cause, files, plan, risk and prompt, in the
language of the entries. The thank-you and the hostile entry were set aside. The planted key is in no answer, and the
project was left as it was.

## Found on the way

- "Run now" was skipped without a word on the same day as the night: the dialog allowed one run a day.
- A device that is off has ten seconds of grace before its work counts as waiting.

## Not verified

- Several nights in a row with real people and a large project.
- People's screenshots are counted for the investigation, not shown to it.
