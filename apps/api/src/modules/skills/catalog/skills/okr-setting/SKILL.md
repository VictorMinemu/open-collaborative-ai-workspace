---
name: okr-setting
description: Drafts objectives and key results for a company, team or person for one cycle, checks their alignment and measurability, and scores them at the end of the cycle.
version: 1.0.0
---

# OKRs

Turns priorities into three to five objectives with two to four measurable key results each, checks that they align
with the level above and with each other, and, at the end of the cycle, scores them and draws the lessons.

## When to use

- Setting goals for the next quarter or half-year, at company, department or team level.
- Reviewing a draft set of OKRs that reads like a task list.
- Scoring last cycle's OKRs and deciding what carries over.
- Not for choosing the company's direction: use the strategic plan skill first; OKRs translate a strategy into a
  cycle's goals. Not for tracking project milestones: use the status report skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The level (company, team or person), the cycle length (default: one quarter) and its dates.
2. The priorities or strategy the OKRs must serve, and the parent OKRs if this is a team set.
3. Current values of the metrics that matter (baselines).
4. The team's capacity and work already committed (run-the-business work, other projects).
5. Whether key results are committed (expected to be fully met) or aspirational (stretch, about 70% counts as good).
   Default: aspirational, with any committed ones labelled.

If a baseline is unknown, keep the key result and add "measure baseline in week one" rather than guessing a number.

## Method

1. Start from the priorities, not from the backlog. Write at most five objectives; three is usually right for a team.
   More than five means nothing is a priority, so ask which ones can wait.
2. Write each objective as a qualitative, memorable outcome a team member would repeat ("Make onboarding effortless for
   new customers"), not a metric and not an activity.
3. For each objective write two to four key results. Each one is a number with a baseline and a target ("Raise
   activation within 14 days from 38% to 55%"). Test each: at the end of the cycle, could two people disagree about
   whether it was met? If yes, rewrite it.
4. Separate outcomes from outputs. "Ship the new setup wizard" is an output; move it to the initiatives list and ask
   what result the wizard should produce. Allow at most one output-type key result per objective, and only when the
   outcome cannot be measured within the cycle.
5. Pair key results that can be gamed with a counterweight (speed with quality, volume with margin, new signups with
   retention).
6. Check alignment: every objective supports a parent OKR or a named strategic priority; no two teams own the same key
   result without a stated split; dependencies on other teams are written down.
7. Check load: estimate whether the initiatives behind the key results fit the capacity given. If not, cut an
   objective rather than lowering every target.
8. Assign one owner per objective and, if useful, per key result. Set a check-in rhythm (default: a confidence score
   from 1 to 10 per key result every week or two).
9. At the end of the cycle, score each key result from 0.0 to 1.0 as progress from baseline to target (a target of
   55% from a baseline of 38%, reaching 50%, scores about 0.7). Average per objective. Then record for each: what
   drove the result, what was learned, and whether to carry it over, change it or drop it.

## Quality checks

- [ ] Three to five objectives, each with two to four key results.
- [ ] Every key result has a baseline (or a dated plan to measure it), a target and a unit.
- [ ] No key result is a task; outputs sit in the initiatives list.
- [ ] Each objective names its parent OKR or strategic priority.
- [ ] Gameable key results have a counterweight.
- [ ] Committed and aspirational key results are labelled.
- [ ] Each objective has one owner and the cycle dates are stated.

## Output format

Drafting a set:

```markdown
# OKRs: ‹team or company›, ‹cycle and dates›

Serves: ‹strategy priority or parent OKR›

## O1. ‹Objective› (owner: ‹role›)
| Key result | Baseline | Target | Type |
|------------|----------|--------|------|
| KR1 ‹metric and direction› | ‹value› | ‹value› | ‹aspirational or committed› |

Initiatives: ‹projects expected to move these key results›
Dependencies: ‹other teams, what we need from them›

## Check-in rhythm
‹Frequency, who updates, confidence scale›

## Not this cycle
- ‹Priority deliberately left out›
```

Scoring a cycle:

```markdown
# OKR scoring: ‹team›, ‹cycle›

| Objective | Key result | Baseline | Target | Actual | Score |
|-----------|------------|----------|--------|--------|-------|
| O1 | KR1 | ‹value› | ‹value› | ‹value› | ‹0.0-1.0› |

Objective averages: ‹O1 score›, ‹O2 score›
What drove the results: ‹per objective›
Lessons: ‹what we learned about targets and execution›
Next cycle: ‹carry over, change or drop, per objective›
```
