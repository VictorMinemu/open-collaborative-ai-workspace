---
name: analysis-plan
description: Writes an analysis plan that pins down the business question, hypotheses, data needed, method, known pitfalls such as survivorship and seasonality, and the deliverable; use it before starting any non-trivial analysis.
version: 1.0.0
---

# Analysis plan

Produces a one-page plan agreed before any query is written: the decision the analysis informs, the question in a
form data can answer, the hypotheses, the data and its known gaps, the method, the pitfalls to guard against and what
will be delivered by when.

## When to use

- Before an analysis that will take more than a day, inform a significant decision, or be shared beyond the team.
- When a request arrives vague ("why are sales down?", "look into churn") and needs scoping before work starts.
- When several people will work on the same question and need one approach.
- Not for reading the result of a finished experiment: the A/B test analysis skill fits that. Not for designing an
  experiment before launch: use the A/B test design skill. For a single well-defined query, go straight to the SQL query
  skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The decision this analysis informs, and who makes it.
2. The question as the requester sees it, and what prompted it.
3. The data available: tables, tools, time range, known quality issues.
4. The deadline and the form the answer should take (a number, a chart, a memo, a model).
5. Prior analyses or beliefs the requester already holds.

If the decision is unclear, propose two plausible ones and ask which; an analysis with no decision attached tends to
expand without end.

## Method

1. Start from the decision. Write "We will use this to decide ‹X›" and the options on the table. If no answer would
   change the decision, say so before doing the work.
2. Restate the question so data can answer it: the population, the metric with its definition, the time window, and
   the comparison ("Did the 30-day retention of accounts created in the third quarter fall compared with the second,
   and in which segments?"). Split broad questions into two to four sub-questions.
3. Write hypotheses before looking at the data, including the boring ones: a tracking or definition change, a mix
   shift between segments, seasonality, a price or product change, an external event. For each, note what evidence
   would support or rule it out.
4. List the data needed per hypothesis: source, fields, grain, time range, and whether it exists. Mark known quality
   issues and the checks to run first (the data quality check skill covers them).
5. Choose the method that fits the question: descriptive breakdowns and trends for "what happened"; cohort or funnel
   analysis for behaviour over time; segmentation to separate mix from rate effects; regression or matched comparisons
   for "what drives"; an experiment when causation matters and one can be run. State the method's limits, especially
   correlation versus causation.
6. Name the pitfalls for this question and the guard against each: survivorship (only analysing customers who stayed),
   seasonality and calendar effects (compare like periods, use year-over-year), selection bias, Simpson's paradox (check
   segment-level trends against the total), small samples, multiple comparisons, definition changes over time, and
   incomplete recent data.
7. Define the deliverable and the criteria for done: the format, the audience, the level of confidence expected, and
   a checkpoint with the requester halfway through to confirm direction.
8. Estimate the effort and the timeline, and list what is out of scope.

## Quality checks

- [ ] The plan names the decision and the person who makes it.
- [ ] The question states population, metric, time window and comparison.
- [ ] Hypotheses include data and definition artefacts, mix shifts and seasonality, written before looking.
- [ ] Each hypothesis has the evidence that would support or rule it out.
- [ ] Pitfalls are specific to this question, each with a guard.
- [ ] The method's causal limits are stated.
- [ ] The deliverable, its audience, a midway checkpoint and the deadline are set.

## Output format

```markdown
# Analysis plan - ‹topic›

**Requester:** ‹name› · **Decision owner:** ‹name› · **Analyst:** ‹name› · **Due:** ‹date›

## Decision
We will use this to decide ‹…›. Options: ‹A›, ‹B›.

## Question
‹Population, metric and definition, time window, comparison.›
- Sub-question 1: ‹…›

## Hypotheses
| # | Hypothesis | Supported if | Ruled out if |
|---|------------|--------------|--------------|
| H1 | ‹…› | ‹evidence› | ‹evidence› |

## Data
| Source | Fields and grain | Time range | Known issues |
|--------|------------------|------------|--------------|
| ‹table or system› | ‹…› | ‹…› | ‹…› |

## Method
‹Approach per sub-question, and its limits.›

## Pitfalls and guards
- ‹pitfall›: ‹guard›

## Deliverable
‹Format, audience, confidence level, midway checkpoint on ‹date›.›

## Out of scope
- ‹…›
```
