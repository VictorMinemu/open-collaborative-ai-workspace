---
name: product-spec
description: Writes a product spec with the problem, target users, goals and non-goals, requirements, testable acceptance criteria and open questions; use it before a team commits to building a feature.
version: 1.0.0
---

# Product spec

Turns an idea, a customer request or a set of notes into a spec a team can estimate, build and test: the problem and
who has it, what success looks like, what is out of scope, the requirements, acceptance criteria in a testable form and
the questions still open.

## When to use

- Before engineering and design commit to a feature, a change to an existing flow or a new integration.
- When a request arrives as a solution ("add a button that exports to a spreadsheet") and the team needs the problem
  behind it.
- When a spec exists but nobody can tell when the work is done.
- Not for a system's internals (how services, data and interfaces fit): the technical design skill fits that. Not for
  ranking several ideas against each other: use the prioritization skill. Not for interview notes: synthesise them first
  with the research synthesis skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The problem in the user's words, and where it came from (support tickets, interviews, sales, data).
2. Who has it: the user type or segment, and roughly how many.
3. What success looks like and how it will be measured.
4. Constraints: deadline, platforms, dependencies, things that must not change.
5. Any existing material: notes, designs, tickets, previous attempts.

When the person does not know a number, write `‹to confirm›` and list it under open questions. Never invent evidence,
user counts or metric baselines.

## Method

1. State the problem before any solution. One paragraph: who, what they are trying to do, what gets in the way, what it
   costs them today (time, money, errors, churn). If the input only describes a solution, ask "what would the user do
   without it?" and write that.
2. Name the users precisely. Prefer a role and a situation ("a support agent closing a refund ticket") over a
   demographic. If there are several, mark one as primary; requirements serve the primary user first.
3. Write two to four goals, each tied to a measure and, where known, a target ("cut median refund handling time from
   ‹x› to ‹y› minutes"). A goal without a measure is a wish: either find the measure or move it to open questions.
4. Write non-goals deliberately. List what a reader might reasonably expect that this release will not do, and why.
   Non-goals prevent scope creep more than any other section.
5. Write requirements as numbered, independent statements of behaviour, not of interface ("The user can undo a refund
   within ten minutes", not "add an undo button"). Tag each Must, Should or Could. If more than half are Must, push back:
   the scope is too large for one release.
6. Give every Must requirement at least one acceptance criterion in Given / When / Then form, with concrete values. Each
   criterion must be checkable by someone who did not write it, and must name the edge cases: empty states, errors,
   permissions, limits, concurrent edits, slow networks.
7. Note the dependencies, risks and the rollout idea (flag, beta group, all at once) in a few lines; leave the technical
   approach to the engineers.
8. Collect open questions with an owner and the date an answer is needed. A question that blocks a Must requirement is
   marked blocking.
9. Re-read as an engineer and a tester would: can you estimate it, and could you write the test plan from it? Cut every
   sentence that does neither.

## Quality checks

- [ ] The problem section contains no solution and names who has the problem.
- [ ] Every goal has a measure; unknown baselines are marked `‹to confirm›`, not invented.
- [ ] Non-goals list at least two things a reader might expect.
- [ ] Every Must requirement has at least one Given / When / Then criterion with concrete values.
- [ ] Error, empty, permission and limit cases are covered for the primary flow.
- [ ] Requirements describe behaviour, not screens or implementation.
- [ ] Every open question has an owner and a needed-by date; blocking ones are marked.

## Output format

```markdown
# ‹Feature name› - product spec

**Status:** ‹draft / in review / approved› · **Owner:** ‹product manager› · **Updated:** ‹date›

## Problem
‹Who, what they try to do, what gets in the way, what it costs today. Evidence: ‹source and count›.›

## Users
- **Primary:** ‹role in a situation›
- **Secondary:** ‹role in a situation›

## Goals
| Goal | Measure | Baseline | Target |
|------|---------|----------|--------|
| ‹goal› | ‹metric› | ‹value or to confirm› | ‹value› |

## Non-goals
- ‹Not in this release, and why›

## Requirements
| # | Requirement | Priority |
|---|-------------|----------|
| R1 | ‹The user can …› | Must |

## Acceptance criteria
**R1**
- Given ‹context›, when ‹action›, then ‹observable result›.
- Given ‹edge case›, when ‹action›, then ‹result›.

## Dependencies and risks
- ‹dependency or risk, and its mitigation›

## Rollout
‹flag, beta group or full release; how success is checked after launch›

## Open questions
| Question | Owner | Needed by | Blocking |
|----------|-------|-----------|----------|
| ‹question?› | ‹name› | ‹date› | ‹yes/no› |
```

End with one line listing the placeholders left to fill.
