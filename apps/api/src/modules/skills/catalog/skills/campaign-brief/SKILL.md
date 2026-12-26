---
name: campaign-brief
description: Writes a one-page campaign brief with the objective, the audience and its insight, a single message, deliverables, channels, KPIs and a timeline; use it before briefing a team or an agency on a campaign.
version: 1.0.0
---

# Campaign brief

Produces a one-page brief that lets designers, writers, media buyers or an agency start work without a meeting: one
objective, one audience with a real insight, one message, the deliverables and channels, how success is measured and
the dates.

## When to use

- Before a campaign starts, when work is about to be handed to other people.
- When a campaign is drifting because each team member describes it differently.
- Not for the plan of a whole quarter or year: use the marketing plan skill. Not for a product release with
  cross-team readiness: use the product launch skill, then write a brief for each campaign inside it.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What the campaign must change, and by how much (awareness, sign-ups, sales, attendance).
2. Who it is for, and what is known about them (research, sales calls, support tickets).
3. Budget, start and end dates, and any fixed channel.
4. Mandatory elements: offer, legal lines, brand rules, approvers.
5. What a similar past campaign achieved, if anything.

If the insight is unknown, propose two candidate insights from what the person gave and mark them as hypotheses to
check with sales or support before production.

## Method

1. Write a single objective in the form "move ‹metric› from ‹baseline› to ‹target› among ‹audience› by ‹date›". If the
   person lists several, pick the one the budget is for and move the rest to secondary metrics.
2. Describe the audience narrowly: who they are, the situation they are in when the campaign reaches them, and what
   they believe today. A brief for "everyone" produces work that speaks to no one.
3. Find the insight: a tension between what the audience wants and what gets in the way, stated in their words
   ("I want to stop chasing invoices, but every tool I try needs a week to set up"). An insight is not a product fact
   and not a demographic.
4. Write one message, the single thing the audience should remember, in one sentence a customer could repeat. Add up
   to three reasons to believe (proof, numbers, demonstrations). If you need two messages, you need two briefs.
5. State the desired response: what the audience should think, feel and do after contact, with the call to action.
6. List the deliverables with format, size or length, channel and owner. Keep the list to what the budget can produce
   well; flag anything that looks underfunded.
7. Define KPIs: one primary tied to the objective, two or three diagnostics (reach, click rate, conversion rate, cost
   per result), and guardrails that must not get worse (unsubscribes, complaints, brand rules).
8. Build the timeline backwards from the launch date: approvals, production, review rounds (two is a sensible default),
   go-live, mid-flight check, wrap-up report.
9. Cut the brief to one page. Anything that does not change what the team makes goes into an appendix or out.

## Quality checks

- [ ] There is exactly one objective with a baseline, a target and a date.
- [ ] The insight is a tension in the audience's words, not a product feature.
- [ ] The message is one sentence, and each reason to believe can be proved.
- [ ] Every deliverable has a format, a channel, an owner and a due date.
- [ ] The primary KPI measures the objective; guardrails are named.
- [ ] The timeline includes approval and review time, working back from launch.
- [ ] The brief fits on one page; mandatory elements and approvers are listed.

## Output format

```markdown
# Campaign brief - ‹campaign name›

**Owner:** ‹name› · **Dates:** ‹start› to ‹end› · **Budget:** ‹amount›

## Objective
Move ‹metric› from ‹baseline› to ‹target› among ‹audience› by ‹date›.

## Audience
‹Who, their situation when we reach them, what they believe today.›

## Insight
"‹Tension in the audience's words.›"

## Message
‹One sentence.›
Reasons to believe: ‹proof 1›; ‹proof 2›; ‹proof 3›

## Desired response
Think ‹…› · Feel ‹…› · Do ‹call to action›

## Deliverables
| Deliverable | Format and length | Channel | Owner | Due |
|-------------|-------------------|---------|-------|-----|

## KPIs
- Primary: ‹metric and target›
- Diagnostics: ‹metrics›
- Guardrails: ‹metrics that must not worsen›

## Timeline
| Date | Milestone |
|------|-----------|

## Mandatories and approvers
‹Offer terms, required lines, brand rules, who approves.›
```
