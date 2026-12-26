---
name: technical-design
description: Writes a technical design document with context, goals and non-goals, options and their trade-offs, the chosen design, data, interfaces, risks, rollout and rollback; use it before building anything hard to undo.
version: 1.0.0
---

# Technical design

Produces a design document engineers can review and build from: why the change is needed, what it must and must not
do, the options considered with honest trade-offs, the chosen design with its data model and interfaces, the risks and
a rollout that can be reversed.

## When to use

- Before building a new service, a schema change, a new integration, a migration or anything several people will
  depend on.
- When a change is expensive to reverse: data formats, public interfaces, storage choices, security boundaries.
- When a pull request keeps growing and reviewers disagree about the approach rather than the code.
- Not for describing what users need: write the product spec first (the product spec skill). Not for reviewing a
  finished change: use the code review checklist skill. Small, easily reversed changes need a paragraph in the change
  description, not a design document.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The problem or the product spec this design serves.
2. The current system around it: components, data stores, who calls what.
3. Constraints: expected load, latency, data size, deadlines, team skills, budget, compliance needs.
4. Options already considered or ruled out, and why.
5. Who reviews and approves the design.

If load or data size is unknown, design for ten times today's figure and state that assumption.

## Method

1. Write the context in a few paragraphs a new team member understands: what exists, what is wrong or missing, and why
   now. Link the need to a product goal or an operational pain with a number where possible.
2. State goals and non-goals as checkable statements ("p95 read latency under 200 ms at 500 requests per second",
   "no change to the public interface"). Non-goals stop the design from absorbing every nearby problem.
3. Describe at least two real options, one of which is often "extend what we have". For each: how it works in a few
   lines, cost to build, cost to run, operational burden, failure modes, how it scales, and how reversible it is. Write
   the trade-offs in a table so reviewers compare like with like.
4. Choose and justify. The rationale names the deciding criteria and admits what the chosen option gives up. If the
   choice depends on an unknown, say what experiment or spike would settle it.
5. Specify the design at the level reviewers need: a component description (a diagram in words or a simple list of
   boxes and arrows), the data model with fields, types, keys and indexes, ownership of each piece of data, and the
   main flows step by step, including the failure paths.
6. Define every interface that crosses a team or service boundary: operations, inputs, outputs, errors, versioning,
   idempotency, timeouts and retries. Interfaces outlive implementations; spend the most care here.
7. Cover the cross-cutting concerns: security (authentication, authorization, data exposure), privacy (personal data,
   retention), observability (metrics, logs, alerts that would tell you it is broken), performance and cost.
8. List risks with likelihood, impact and mitigation, and the open questions with owners.
9. Plan the rollout: behind a flag, dual writes or a shadow read where data moves, the steps in order, the metric that
   decides each step, and a rollback for every step. A step without a rollback is called out and justified, such as a
   one-way data migration with a verified backup.

## Quality checks

- [ ] Goals are measurable and non-goals are listed.
- [ ] At least two options are compared on the same criteria, including reversibility.
- [ ] The decision names what the chosen option gives up.
- [ ] Every cross-boundary interface defines errors, versioning, timeouts and idempotency.
- [ ] The data model shows keys, indexes and data ownership.
- [ ] Security, privacy and observability each have a concrete paragraph, not a placeholder.
- [ ] Every rollout step has a deciding metric and a rollback, or a stated reason why it cannot be reversed.

## Output format

```markdown
# ‹Design title›

**Author:** ‹name› · **Reviewers:** ‹names› · **Status:** ‹draft / in review / approved› · **Updated:** ‹date›

## Context
‹What exists, what is missing or wrong, why now.›

## Goals and non-goals
- Goal: ‹measurable statement›
- Non-goal: ‹what this will not do›

## Options
| Criterion | Option A: ‹name› | Option B: ‹name› |
|-----------|------------------|------------------|
| Build cost | ‹…› | ‹…› |
| Run cost and operations | ‹…› | ‹…› |
| Failure modes | ‹…› | ‹…› |
| Scaling | ‹…› | ‹…› |
| Reversibility | ‹…› | ‹…› |

## Decision
‹Chosen option, deciding criteria, what it gives up.›

## Design
### Components and flows
‹Boxes and arrows in words; main and failure flows.›
### Data model
| Entity | Fields and types | Keys and indexes | Owner |
|--------|------------------|------------------|-------|
### Interfaces
‹Operation, input, output, errors, versioning, timeouts, retries, idempotency.›

## Security, privacy, observability, cost
‹One paragraph each.›

## Risks and open questions
| Risk or question | Likelihood / impact | Mitigation or owner |
|------------------|---------------------|---------------------|

## Rollout and rollback
| Step | Deciding metric | Rollback |
|------|-----------------|----------|
| ‹step› | ‹metric and threshold› | ‹how to undo› |
```
