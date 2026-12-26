---
name: status-report
description: Writes a project status report with red, amber or green ratings defined by stated criteria, progress against plan, risks and issues, and the decisions needed from the sponsor or steering group.
version: 1.0.0
---

# Status report

Produces a weekly or fortnightly project status report: an overall rating and ratings for schedule, budget and scope
judged against criteria written on the report, what was done and what is next against the plan, the risks and issues
that matter, and the decisions the project needs.

## When to use

- The regular report from a project manager to a sponsor, steering group or programme office.
- Rolling up several workstreams into one view.
- When reports say "green" until the week a project is suddenly late.
- Not for a board or investor update on the whole company: use the board update skill. Not for one-off decisions
  with options: use the decision memo skill. For a complete risk list, keep a risk register (the risk register
  skill) and summarise it here.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The project, the reporting period and the audience.
2. The plan baseline: milestones with dates, the budget, the agreed scope.
3. What was completed and what slipped this period, with the current forecast dates.
4. Budget spent to date and the forecast at completion.
5. Open risks, issues and decisions waiting.

If no baseline exists, say the rating cannot be judged against a plan and propose setting one; do not rate green by
default.

## Method

1. State the rating criteria on the report, using these defaults unless the organization has its own. Green: on
   track; forecast milestone dates within one week of plan, forecast cost within 5% of budget, no scope change pending.
   Amber: at risk but recoverable by the team; a milestone forecast one to four weeks late, cost 5% to 10% over, or an
   unresolved issue the team can still fix. Red: needs help from outside the team; a milestone more than four weeks
   late, cost more than 10% over, or a decision or resource only the sponsor can provide.
2. Rate schedule, budget, scope and, if useful, quality or resources separately, then the overall rating as the worst
   of the critical dimensions unless explicitly justified. Show the previous period's rating and the trend.
3. Report progress against the baseline: milestones with planned date, forecast date and status. Report percent
   complete only for work that is measured (deliverables accepted), never as an estimate of effort spent.
4. Write accomplishments as completed outputs (three to five), and next period's plan as commitments the team expects
   to finish.
5. Separate risks (may happen) from issues (happening now). For each of the top three to five, give the impact, the
   response, the owner and the date. New or escalating items first.
6. State decisions needed in a form the reader can answer: the question, the options, the recommendation and the
   date by which the decision is needed, with the consequence of delay.
7. Rate honestly. If the forecast moved, say so in the first line with the cause; an amber report early is worth more
   than a red one late. Never change the baseline silently; a re-baseline needs the sponsor's approval and is noted.
8. Keep the main report to one page; put workstream detail in an appendix.

## Quality checks

- [ ] The rating criteria are written on the report and each rating follows from them.
- [ ] Every rating shows the previous period and the trend.
- [ ] Milestones show planned and forecast dates against the approved baseline.
- [ ] Risks and issues are separated, each with an owner, a response and a date.
- [ ] Every decision needed has options, a recommendation and a needed-by date.
- [ ] Any slip or re-baseline is stated in the summary, not only in the tables.
- [ ] The main report fits on one page.

## Output format

```markdown
# Status: ‹project›, ‹period›

**Overall:** ‹Green, Amber or Red› (last period: ‹rating›, trend ‹up, flat, down›)
‹One or two lines: the most important change and why.›

| Dimension | Rating | Last | Reason |
|-----------|--------|------|--------|
| Schedule | | | |
| Budget | | | |
| Scope | | | |

Criteria: Green ‹…› · Amber ‹…› · Red ‹…›

## Milestones
| Milestone | Planned | Forecast | Status |
|-----------|---------|----------|--------|
| ‹milestone› | ‹date› | ‹date› | ‹done, on track, at risk, late› |

## Budget
Spent to date: ‹amount› of ‹budget› · Forecast at completion: ‹amount› (‹variance %›)

## Done this period
- ‹Completed output›

## Next period
- ‹Commitment›

## Risks and issues
| Type | Description | Impact | Response | Owner | Date |
|------|-------------|--------|----------|-------|------|
| ‹risk or issue› | ‹description› | ‹impact› | ‹response› | ‹role› | ‹date› |

## Decisions needed
| Decision | Options | Recommendation | Needed by | If delayed |
|----------|---------|----------------|-----------|------------|
```
