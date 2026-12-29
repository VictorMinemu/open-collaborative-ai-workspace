---
quick_id: 261229-pls
verified: 2026-12-29T07:39:20Z
commit: 8be92aa1a
status: gaps_found
score: 5/7 must-haves verified
behavior_unverified: 0
overrides_applied: 0
gaps:
  - truth: "The same item is never told twice; the daily cap and quiet hours hold; the rest arrives in the summary."
    status: failed
    reason: "Nothing is told twice and the caps hold, but the rest does not always arrive. Four cases lose it without a word. All reproduced on this tree."
    artifacts:
      - path: "apps/api/src/modules/automation/watch.ts"
        issue: "Lines 261-262: an item told once is dropped for 180 days, also when its situation changed"
      - path: "apps/api/src/modules/automation/runner.ts"
        issue: "Lines 112-113: a late tick jumps to the next instant after now and skips the day's summary"
      - path: "apps/api/src/modules/automation/watch.ts"
        issue: "Lines 264-303: the last run of a watch with an end date still holds items, and nothing runs after it"
      - path: "apps/api/src/modules/automation/watch.ts"
        issue: "Lines 131-133 and 153-154: after a change of summary time, earlier summaries are not recognised and the next one looks back only 24 hours"
    missing:
      - "Tell an item again when its state changes (a state in the report, or in the key), and say so in the tool text"
      - "When the late tick jumps, keep the summary if one fell in the gap"
      - "Tell everything held on the last run"
      - "Recognise a past summary without asking the current settings, for example by storing the kind on the run"
  - truth: "A missing or lost account is told once with the way to fix it, and other accounts keep working."
    status: partial
    reason: "It works for one lost account. A second one can go unsaid, a failed read that is not a sign-in problem depends on the model alone, and an account lost at the edge of quiet hours is neither said nor looked at again. The first and third are reproduced."
    artifacts:
      - path: "apps/api/src/modules/automation/watch.ts"
        issue: "Line 410: the platform's own notice needs no named service and no open episode"
      - path: "apps/api/src/modules/agent-channel/connectors.ts"
        issue: "Lines 1210-1216: a timeout or an upstream error leaves no mark on the run"
      - path: "apps/api/src/modules/automation/watch.ts"
        issue: "Line 315: when muted, the lost service is not recorded either"
    missing:
      - "Compare the service that failed (`background_failures.server_id`) with what was already told"
      - "Refuse an empty report when every read of the turn failed, or treat it as a failure"
      - "Record the episode when muted and tell it on the next check that may speak"
human_verification:
  - test: "On staging, with a real OpenClaw cell, a real mailbox and an order or project service: ask for a watch and leave it for two days."
    expected: "It speaks only about what matters, gives the reason, and stays silent otherwise."
    why_human: "What the model calls important, and whether it names a failed service, is not tested anywhere. The cell is played by hand in every test."
---

# Quick task 261229-pls: verification

> **After this report:** gaps 1 to 6 are closed, each with a test that fails on the commit verified here. For gap 7 a report now takes 50 items; reading the week again stays as a stated cost. The docs line is corrected. The human check remains. The verifier did not run again.

**Goal:** by talking to their own agent, a person gets a watch over mail, projects and orders that says only what matters and why, with a daily summary, and that never fails in silence.

**Status:** gaps_found. The main path and the security limits hold. The gaps are about items or failures that nobody hears about.

## Truths

| # | Truth | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Asking in the chat gives one card with what, when and where, and one tap (or starts at once under ADR-0150) | VERIFIED | `watches.int.test.ts:593,722`. The hash covers every watch setting |
| 2 | A check with nothing new posts nothing and is not a failure | VERIFIED | `watches.int.test.ts:168` checks chat, notices, card and failure count |
| 3 | Never told twice; cap and quiet hours hold; the rest arrives in the summary | FAILED (blocker) | Gaps 1 to 4, reproduced |
| 4 | A watch turn cannot write, whatever a mail says | VERIFIED | `turn-policy.ts:2210` keeps only read tools. `connectors.ts:891` refuses the rest, and `cards.ts:251` refuses posts and cards |
| 5 | A lost account is told once, and the others keep working | PARTIAL (warning) | Gaps 5 and 6 |
| 6 | Settings change by talking and in the editor; pause and delete work | VERIFIED | `watches.int.test.ts:593,775`, `watch-fields.tsx`. Gap 4 is a side effect of a change |
| 7 | Nothing crosses people or organizations | VERIFIED | Owner-only and tenant row security, foreign keys that include the owner, `watches.int.test.ts:542,835` |

The run never uses ADR-0150's permission. `proveConsent` accepts only turns started by a person's message (`chat-consent.ts:166`), and the run has no tool that could ask.

## Gaps

I ran scenarios 1 to 6 in a temporary test on real PostgreSQL, now removed. The upstream-error half of gap 5 and all of gap 7 come from reading the code.

### 1. Blocker: an item that gets worse is never told

1. A check reports order 1042, "Due in three days". The person is told.
2. The next day the supplier cancels it. The agent reports 1042 again as urgent.
3. Result: `told 0, held 0, known 1`. Nothing is said, and it does not reach the summary either. This lasts 180 days.

The tool text asks for this key: "message id, order number, the same every time". For mail it is right, because each message is new. For orders and projects it silences the second half of their life, and "are my orders on time?" is one of the three requests this task answers. `mention-mapper.ts:1751` adds to it: "look at what is new since" does not describe an order that becomes late because nothing happened.

ADR-0157 does not list this limit. If it is accepted, it should.

### 2. Blocker: a short outage drops the daily summary

Checks run every hour and the summary is at 20:30. The server is down from 19:59 to 20:35.

- The 20:00 check runs late, as it should.
- The next run is set to 21:00. The 20:30 summary has no run, no record and no notice.
- What was waiting for it waits another day. On a Friday, until Monday.

For an ordinary schedule the jump is harmless, because every run does the same. Here it skips a different one. Any restart that covers a check and the summary after it does this.

### 3. Warning: what the last run holds is never told

A watch has an end date. Its last check finds an urgent item after the daily cap. The item is stored as waiting, the watch has already ended, and no run comes after. The person gets "finished its last run".

A minor item found after the last summary has the same end. The editor hides the end date for a watch, but "only until Friday" can set it by talking (`ocw_automation_manage`, `when.endsOn`).

### 4. Warning: moving the summary loses the days before it

A watch only writes a summary, on working days at 08:00. During the weekend the person moves it to 09:00. On Monday it looks from Sunday 09:00 instead of Friday 08:00, so Friday's and Saturday's mail is in no summary.

Reproduced with the last summary three days earlier. Unchanged, it looks from that summary. Changed, from 24 hours ago. Gaps of one day are not affected.

### 5. Warning: a second lost account, or a failed read, can go unsaid

- **Second account:** Shopify is missing and was told. Then Gmail expires and the API sees it. The agent names only Shopify, or nothing. Result: no message and no notice for as long as Shopify is missing. With no open episode, the platform does notify.
- **Other errors:** Gmail times out or answers with an error. Only sign-in problems mark the run. If the agent then sends an empty report, the check ends as "nothing new" and the next one starts after it, so that mail is never looked at.

Both need the agent to forget to name the service. Its instructions ask for it, but the API holds the facts and does not use them.

### 6. Warning: an account lost as quiet hours begin leaves a hole

A check starts at 21:58 and reports at 22:01, already quiet, that Gmail failed. It says nothing, which is right, but it does not record it either. If Gmail works again by morning, the first check looks from 21:58. The mail between the previous check and 21:58 is never looked at, and nobody hears about it. Pausing a watch while it looks does the same.

### 7. Warning: a service that stays missing makes every check reread a week

While a service is missing, `since` stays at the last check that worked, up to seven days back (`watch.ts:135-160`), for all services. The agent does not know what was already told, and a report takes 20 items. In a busy mailbox the known items can fill the report and push the new one out. A person who disconnected Shopify on purpose stays like this until they edit the watch.

## What I tried and did not break

- Two reports of one run, a report after 15 minutes, after Stop, from another agent, or with another organization's token.
- A read tool that a rule says must ask first, and a server trusted for chained calls. Neither is offered.
- Text of a mail in audit, notices or told rows. Only ids, counts and hashes.
- Pausing another schedule from the watch's own chat. Refused.

## Other checks

- No TODO, FIXME or similar markers in the changed files.
- `docs/self-hosting/automations.md:32` says people "accept the card". In the direct chat it now starts at once.
- `261229-pls-SUMMARY.md` does not exist yet, so there are no claims to compare.
- `e2e/tests/watches.spec.ts` and `e2e/support/fake-cell-plugin.ts` have uncommitted changes. I did not run the e2e.
- I read the existing watch tests and did not rerun that suite.

## Only a person can check

1. Two days with a real cell and a real mailbox, on staging. Every test plays the agent by hand, so its judgement is unproven.

---

_Verifier: Claude (gsd-verifier)_
