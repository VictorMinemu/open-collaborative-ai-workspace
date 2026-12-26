---
name: board-update
description: Writes a periodic board or investor update with one page of highlights, metrics against plan, cash and runway, the main risks and specific asks of the board.
version: 1.0.0
---

# Board update

Produces the update a chief executive sends to the board or investors before a meeting or each month or quarter: a
one-page summary first, then the numbers against plan, cash and runway, risks, and the help or decisions the company
needs from the board.

## When to use

- Monthly or quarterly updates to a board, investors or a parent company.
- The pre-read for a board meeting.
- Not for a single decision that needs board approval with full analysis: write a decision memo and attach it. Not for
  the internal team status of one project: use the status report skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The period, the audience (board, investors, parent) and the previous update if there is one.
2. Key metrics for the period with the plan or budget figures and the same period last year where relevant.
3. Cash at the end of the period, average net burn or cash generation over the last three months, and any committed
   financing.
4. What went well, what went badly, and anything the board will already have heard about.
5. What the company needs from the board: decisions, introductions, advice, approvals.

If a plan figure is missing, show the actual and mark the plan as `‹plan›`; never fill it with an estimate.

## Method

1. Lead with the one-page summary: three to five highlights and two to three lowlights, each one sentence with a
   number. Put lowlights in the summary, not buried later; boards lose trust when bad news surfaces late.
2. Build the metrics table with actual, plan, variance and the prior period. Keep the same metrics and definitions as
   the previous update; if a definition changed, say so in a footnote and restate the prior figure.
3. Explain only material variances (as a default, more than 10% or more than an amount the person names). For each,
   give the cause and what management is doing about it, in two lines.
4. Calculate runway as cash on hand divided by average monthly net burn over the last three months. State whether it
   includes committed but undrawn financing, and give the date cash would reach the minimum the company wants to hold,
   not just zero. If the company generates cash, say so and skip runway.
5. List the top three risks with likelihood, impact and the mitigation in progress. Include a risk the board has not
   heard about yet if one exists; repeat known risks only with what changed.
6. Write the asks as specific requests with a named outcome and a date ("Introductions to two procurement heads at
   large retailers by month end"), separated into decisions needed at the meeting and help wanted between meetings.
7. Keep the tone factual: no adjectives without numbers, no blame, no surprises saved for the meeting.
8. Put supporting detail (department updates, pipeline, hiring) in an appendix so the main body fits two pages.

## Quality checks

- [ ] The first page alone tells a board member how the period went, including the bad news.
- [ ] Every metric shows actual against plan and the variance; definitions match the previous update or the change is
      noted.
- [ ] Runway states its formula inputs, whether it counts committed financing, and a date.
- [ ] Each material variance has a cause and an action.
- [ ] Every ask is specific, has a date and says whether it is a decision or help.
- [ ] No figure appears that the person did not provide; gaps are placeholders.

## Output format

```markdown
# ‹Company› board update: ‹period›

## Summary
**Highlights**
- ‹One sentence with a number›
**Lowlights**
- ‹One sentence with a number and what we are doing›

## Metrics against plan
| Metric | Actual | Plan | Variance | Prior period |
|--------|--------|------|----------|--------------|
| ‹metric› | ‹value› | ‹value› | ‹+/- value, %› | ‹value› |

Variance notes: ‹cause and action for each material variance›

## Cash and runway
- Cash at ‹date›: ‹amount›
- Average monthly net burn (last three months): ‹amount›
- Runway: ‹months› to ‹date› (‹includes or excludes› committed financing; minimum cash ‹amount›)

## Top risks
| Risk | Likelihood | Impact | Mitigation | Change since last update |
|------|------------|--------|------------|--------------------------|
| ‹risk› | ‹low, medium, high› | ‹low, medium, high› | ‹action› | ‹new or what changed› |

## Asks of the board
**Decisions at the meeting**
1. ‹Decision, with the recommendation›
**Help between meetings**
1. ‹Specific request, outcome, date›

## Appendix
‹Department updates, pipeline, hiring, product›
```
