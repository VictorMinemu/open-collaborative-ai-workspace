---
name: prioritization
description: Scores a backlog with a stated framework such as reach, impact, confidence and effort, then returns a ranked list with the trade-offs and what was left out; use it when there are more ideas than capacity.
version: 1.0.0
---

# Prioritization

Ranks a list of candidate features, fixes or initiatives with an explicit framework, so the order can be explained and
challenged: a scored table, the trade-offs behind the top of the list, a ranked list that fits capacity and a clear
record of what did not make it.

## When to use

- At planning time, when the backlog holds more work than the team can do.
- When stakeholders each push their own item and the team needs a shared, visible basis for saying no.
- When a new request arrives mid-cycle and must be compared with what is already planned.
- Not for communicating the plan once it is decided: the roadmap update skill fits that. Not for a single yes or no on
  one large bet with several options: the decision memo skill fits better.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The candidate items, each with a line on the problem it solves.
2. The goal the ranking serves this period (growth, retention, revenue, cost, risk).
3. The team's capacity for the period, in person-weeks or sprints.
4. What is already fixed: commitments, legal or security deadlines, dependencies.
5. Data available per item: users affected, requests, revenue at stake, effort estimates.

If no framework is named, use reach, impact, confidence and effort. If effort is unknown, ask engineering for a rough
size (small, medium, large) and convert it to person-weeks, labelled as an estimate.

## Method

1. Choose the framework and state why. Reach, impact, confidence and effort suits product features with some data;
   value against effort on a two-by-two suits a quick triage of many small items; weighted scoring suits items judged on
   several strategic criteria; cost of delay suits work whose value decays with time. Use one framework for the whole
   list.
2. Separate the non-negotiables first: legal, security and contractual commitments are placed above the line with a
   note, not scored against features.
3. Define each scale before scoring. Reach: users or accounts affected per period, from a stated source. Impact: 3
   massive, 2 high, 1 medium, 0.5 low, 0.25 minimal, against the period's goal. Confidence: 100, 80 or 50 percent,
   based on evidence (data and research, some evidence, a hunch). Effort: person-weeks across all disciplines.
4. Score every item on the same basis, writing the evidence for reach and confidence beside the number. Score = reach
   times impact times confidence, divided by effort. Do not adjust a score to reach a desired order; change the
   evidence or say the framework does not fit.
5. Sort by score, then run a sense check. Look for items that unlock others (move them up and say so), items too large
   to compare (split them), clusters of near-equal scores (treat as ties and break them by the goal or by risk), and
   items with low confidence but high stakes (consider a cheap test first).
6. Draw the capacity line. Add items down the ranked list until the effort reaches about 80 percent of capacity; the
   rest are below the line.
7. Write the trade-offs: for each of the top items, what it displaced, and for each notable item below the line, why it
   lost and what would change that (new evidence, a smaller scope, a partner team).
8. List the assumptions that, if wrong, would change the top five, so reviewers know what to challenge.

## Quality checks

- [ ] The framework and every scale are defined before any score appears.
- [ ] Every reach and confidence value states its evidence or is marked as an estimate.
- [ ] Non-negotiable items are shown separately, not hidden inside scores.
- [ ] The ranked list above the line fits about 80 percent of capacity.
- [ ] Every notable item below the line has a reason and a condition to reconsider it.
- [ ] Ties and dependencies are called out rather than resolved silently.
- [ ] Key assumptions behind the top five are listed.

## Output format

```markdown
# Prioritization - ‹team or product›, ‹period›

**Goal:** ‹goal› · **Capacity:** ‹person-weeks› · **Framework:** ‹name, and why›

## Scales
- Reach: ‹unit and source› · Impact: 3 / 2 / 1 / 0.5 / 0.25 · Confidence: 100 / 80 / 50 % · Effort: person-weeks

## Fixed commitments
- ‹item› - ‹reason: legal, security, contract› - ‹effort›

## Scored backlog
| Item | Reach | Impact | Confidence | Effort | Score | Evidence |
|------|-------|--------|------------|--------|-------|----------|
| ‹item› | ‹n› | ‹x› | ‹%› | ‹pw› | ‹score› | ‹source› |

## Ranked list (above the line)
1. ‹item› - ‹score› - ‹one-line rationale›

## Below the line
| Item | Why it lost | Would move up if |
|------|-------------|------------------|
| ‹item› | ‹reason› | ‹condition› |

## Trade-offs and assumptions
- ‹what the top items displaced›
- ‹assumption that would change the order if wrong›
```
