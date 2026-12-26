---
name: pipeline-review
description: Reviews a sales pipeline deal by deal against evidence and stage exit criteria, flags risks and stale or misstaged deals, assigns a forecast category and lists actions with owners; use it for a weekly pipeline meeting or a forecast call.
version: 1.0.0
---

# Pipeline review

Turns a pipeline export and the seller's notes into a review a manager can run in a meeting: each deal checked against
evidence, the stage it really is in, the risks, a forecast category, and one or two actions with an owner and a date.

## When to use

- The weekly or fortnightly pipeline meeting of a sales team or a single seller.
- Before a forecast call, to separate what will close from what is hoped for.
- Cleaning a pipeline that has grown stale or optimistic.
- Not for preparing one specific deal's next call: use the discovery call prep skill. Not for analysing a lost deal in
  depth: write a short win-loss note instead.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The pipeline: deal name, amount, stage, expected close date, owner, last activity date, next step (a pasted table or
   export is fine).
2. The stage definitions and their exit criteria, if the team has them; otherwise use the defaults in the method.
3. The period being forecast and the target or quota for it.
4. Forecast categories the team uses (default: commit, best case, pipeline, omitted).
5. Notes per deal for the largest or most uncertain ones.

## Method

1. Start with hygiene across the whole list. Flag deals with a close date in the past, no next step, no activity in 14
   days or more (adjust to the sales cycle), an amount of zero, or a stage that has not changed for twice the usual
   time in that stage. These are fixed before any forecasting.
2. Check each deal's stage against exit criteria based on what the buyer did, not what the seller did. Default
   criteria:
   - Qualified: a confirmed problem and a contact who owns it.
   - Discovery done: impact understood, decision process and decision maker known.
   - Solution agreed: the buyer confirmed the approach fits and named success criteria.
   - Proposal: the proposal was sent and discussed with the decision maker.
   - Negotiation: commercial or legal terms are being worked on, a signature date is set.
   A deal that misses its stage's criteria moves back, whatever its age.
3. For each deal above a materiality threshold (default: the larger of the top ten or anything over a tenth of the
   period's target), write the evidence in one line: the last buyer action, the next agreed step with its date, and who
   on the buyer side is engaged.
4. Name the risks: single-threaded (one contact only), no access to the decision maker, no agreed timeline, a
   competitor active, budget not confirmed, legal or security review not started, a close date that leaves less time
   than the buyer's own process needs.
5. Assign a forecast category from evidence: commit only when the decision maker agreed the timeline and the remaining
   steps fit before the period ends; best case when one significant risk remains; pipeline otherwise; omitted when the
   deal will not close this period. Explain each move between categories.
6. Roll up: totals per category against target, the gap to target, and the coverage ratio of open pipeline to the
   remaining target. State the ratio the team usually needs (often three times for a new business pipeline) as an
   assumption.
7. Write one or two actions per material deal: a specific step with an owner and a date ("Book a call with the finance
   lead before ‹date›"), and actions for the hygiene list. Avoid generic advice such as "push for close".
8. End with what the manager should decide or help with: deals to escalate, resources to add, deals to drop.

## Quality checks

- [ ] Every hygiene issue (past date, no next step, stale activity, frozen stage) is listed.
- [ ] Stages are judged by buyer actions; misstaged deals are moved and the reason is stated.
- [ ] Each material deal has one line of evidence, its risks and a forecast category.
- [ ] Commit deals have decision-maker agreement and a timeline that fits the period.
- [ ] Totals, gap to target and coverage add up from the table.
- [ ] Each action has an owner and a date.
- [ ] No deal amount, stage or date is changed without saying so.

## Output format

```markdown
# Pipeline review - ‹team or seller›, ‹period›, ‹date›

## Summary
- **Target:** ‹amount›   **Commit:** ‹amount›   **Best case:** ‹amount›   **Gap:** ‹amount›
- **Coverage:** ‹open pipeline ÷ remaining target› (‹assumed needed ratio›)
- ‹One line on the biggest change since the last review›

## Hygiene fixes
| Deal | Issue | Fix | Owner |
|------|-------|-----|-------|

## Material deals
| Deal | Amount | Stage (reviewed) | Evidence | Risks | Category | Action, owner, date |
|------|--------|------------------|----------|-------|----------|---------------------|

## Moves since last review
- ‹Deal›: ‹old → new stage or category› because ‹reason›

## Manager decisions and help
1. ‹Escalate, resource, drop›
```
