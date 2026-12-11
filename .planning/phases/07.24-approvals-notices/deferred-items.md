# Phase 07.24 deferred items

Out-of-scope or follow-up findings logged by the executors, collected at the phase gate (07.24-45). None blocks the
group; each is recorded for the owner's review and a later plan.

## Open product items (owner review)

- **A notice back from snooze lands at its creation position in Open, not at the top** (UI-SPEC § 6.3). Open is sorted
  by `created_at`; the returned notice is unseen, counted and toasted once, but it does not jump to the top. Fixing it
  needs a schema change: a sort column (for example `returned_at` or a `sort_at` set by `app.unsnooze_notice`), an index
  and a cursor change in `GET /me/notices`. Found in plan 35, confirmed by plan 42 (`notices.spec.ts` asserts only "back
  in Open, unseen, counted, toasted once").
- **On phones the Snoozed tab shows the return time twice** (cosmetic): "Until 11 Dec, 18:51" in the right column and a
  truncated "Snoozed until 11 D…" in the meta line at 390 px. One of the two should go in
  `apps/web/components/agent/notices/notice-row.tsx`. Plan 42.
- **Repeats "Next runs" uses a different date format** ("Fri, Dec 11, 5:00 PM") from the rest of the automation editor
  ("Fri 11 Dec"). Pre-existing 07.23 formatting, not changed by plan 41.
- **A question in a conversation the viewer can no longer read is not listed in Approvals.** Plan 16's deliberate
  deviation from the must-have that every pending decision of the viewer is listed (D-36 holds for approvals): the
  question can only be answered through `POST /cards/:messageId/answer`, which reads the conversation first and answers
  404, so listing it would offer a decision that cannot be made. It expires after 7 days as usual.
- **Model per automation exists only for a personal agent's DM runs delivered as a new chat** (the API rule
  `model_needs_new_chat`; "A new chat each run" is personal-only), not for team bots as UI-SPEC § 8.3 drew it. Plans 03,
  17 and 38. A team-bot model would need run-owned sessions for channel targets.
- **`OCW_TEST_ROUTES` env gate** (`on | off`, default `on` only under `NODE_ENV=test`, `on` refused in production) now
  mounts the test-only routes `POST /api/v1/test/questions/:id/expire` and `POST /api/v1/test/notices/digest-now`; it is
  turned on in `scripts/e2e-isolated.sh`, `.github/workflows/ci.yml` and `.woodpecker/e2e.yaml`. Plans 40 and 42.
  Recorded so a self-hoster never sets it.

## Known pre-existing failure (not 07.24)

- `e2e/tests/hr-onboarding.spec.ts` "history comes in from Excel through a preview the HR agent explains" fails on
  `main` too (HR import path, untouched by 07.24). Regression plans 43 and 44 did not run it.

## Smaller follow-ups found by the plans

- **Run now still works on an ended automation** through the API (the UI hides it), and the run card shows no Schedule
  field for a one-off. Plan 10.
- **Run now over budget is skipped without a notice** (`service.runNow`); the scheduled path writes
  `automation.budget_hit`. Plan 24.
- **`onceInstant` and cron-parser treat a time skipped by DST differently** (03:00 vs 03:30 on the spring-forward day).
  Plan 03.
- **The tool-call item's context line in Approvals still reads "DM"** for a personal agent's first chat. Plan 40.
- **The 07.23 newest-chat `router.replace` race** also exists on the Approvals, Notices and Scheduled pages (a fast
  click can be replaced by the newest chat). Plan 37.
- **The New task sheet still offers Webhook and Mail triggers**, whose automations are not listed under Scheduled; the
  Scheduled row's cron sentence is in the automation's zone while its When column is in the person's zone. Plan 37.
- **`run-history.tsx` still reads `trigger.schedule?.timeZone`**; and `triggers.test.tsx` "the webhook panel" (2 cases)
  fails under `TZ=Pacific/Auckland` (pre-existing). Plan 34.
- **The profile Time zone section has no e2e and no `0724-profile-time-zone-*` screenshots.** Plan 20.
- **Pointers use `/chat/dm/<id>?m=<message>`** for a personal agent's first chat (forwarded by the web); adding
  `/agent` to `AGENT_CARD_ROUTE_PREFIXES` would let them point at `/agent/c/<id>` directly. Plan 16.
- **The desktop OS popup that follows a notice** is verified by the owner by hand (Electron is not driven by the e2e).
