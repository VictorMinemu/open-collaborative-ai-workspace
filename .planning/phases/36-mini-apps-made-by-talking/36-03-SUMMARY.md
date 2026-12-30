---
phase: 36-mini-apps-made-by-talking
plan: "03"
subsystem: apps, work-connectors
status: complete
tags: [mini-apps, work-zone, connector-bridge]
requires: ["36-02"]
provides:
  - "Tools mini_apps and mini_app_data in the connector grant of every prompt whose author may use mini apps"
  - "The organization's rules per tool, plan mode, outside marks and the bridge's own approval hold for them"
affects: [36-04, 36-05]
key-files:
  created:
    - apps/api/src/modules/apps/work-zone.ts
    - apps/api/src/modules/work-connectors/mini-apps.int.test.ts
completed: 2026-12-29
---

# Phase 36 Plan 03: The same from Work Zone

A Claude Code or Codex session makes, changes and fills the mini apps of whoever wrote its prompt. The tools travel in
the connector grant (ADR-0117), so a runtime that is already installed shows them without an update.

## Verification

| Check | Result |
| --- | --- |
| Real PostgreSQL and a signed Device Link: guide, make, repair, change, fill, long pages in parts, plan mode, approval after outside content (yes, no, taken back meanwhile), repeated request, rules per tool | pass |
| The connector bridge as it was (grants, approvals, ledger, sponsors, shared sessions) | pass |
| Agent tools in the chat | pass |
| Real Claude Code on this Mac (one prompt): made a truck app in one save, tried it with a test record, took the record out, answered with a link that opens it | pass, 53 s |
| Real Codex on this Mac (one prompt): added a field to the form, list and search of that same app and three example records, seven calls, none refused | pass, 2 min 23 s |

## Found on the way

- A rule of the organization that denies one of the two tools held in the chat and not here. It holds in both now.
- A refusal that names fields of somebody else's app did not mark the session. It does now.

## Not verified

- A runtime installed from an earlier release, on another computer. The frames it reads did not change.
