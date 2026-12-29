---
quick_id: 261229-pls
title: Proactive pulse, watches over connected sources
branch: feat/proactive-pulse
adr: 0157
migration: 20270117090000_automation_watch
---

# Plan

## must_haves

- Asking in the agent's chat leads to one card that says what is watched, when, from which accounts, and to one tap.
- A check with nothing new posts nothing and does not count as a failure.
- The same item is never told twice; the daily cap and quiet hours hold; the rest arrives in the summary.
- A watch turn cannot write anywhere, whatever a mail says.
- A missing or lost account is told once with the way to fix it, and other accounts keep working.
- Settings change by talking and in the existing automation editor; pause and delete work as today.
- Nothing of one organization or person is reachable from another.

## Tasks (test first in each)

1. **Contracts and schedule.** `AutomationWatch`, `ocw_watch_report` schemas, event field, `nextInstant` for a watch.
2. **Migration.** `watch` on `automations` and `automation_drafts`; `automation_watch_items` with RLS + owner policy;
   isolation and upgrade tests.
3. **API runs.** Standing chat and card, run event facts, report route, failure notices once a day, tool offer.
4. **Proposal, change, service.** `watch` through propose, card fields, hash, create, update and manage.
5. **Plugin.** Tool, mirrors, run block, silent end, guidance.
6. **Web.** Watch settings in the editor and a line in the scheduled list; desktop and mobile screenshots.
7. **Docs and review.** ADR-0157, about-ocw skill, independent review, focused checks, `pnpm guard`, summary.
