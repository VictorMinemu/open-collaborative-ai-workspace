---
name: raci-matrix
description: Builds a RACI matrix of who is Responsible, Accountable, Consulted and Informed for each deliverable or decision, with exactly one Accountable per row and flags for gaps and overload.
version: 1.0.0
---

# RACI matrix

Produces a responsibility matrix for a project, process or team: one row per deliverable, activity or decision, one
column per role, each cell marked R, A, C or I, with exactly one Accountable per row and a list of the problems the
matrix reveals.

## When to use

- After a project charter is agreed, to settle who does what before work starts.
- When work falls between teams, decisions stall or two people think they own the same thing.
- Documenting a recurring process (hiring, month-end, releases) so new people know their part.
- Not for scoping the project itself: use the project charter skill first. Not for a single decision's approval
  path: the decision memo skill names the decider. Not for weekly progress: use the status report skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The scope: the project, process or team the matrix covers.
2. The deliverables, activities or decisions to include, or permission to draft them from a charter or plan.
3. The roles or people involved, including outside teams and suppliers.
4. Where confusion or conflict exists today.
5. Whether to use roles (recommended; the matrix survives people changing jobs) or named people.

If no list of activities exists, draft 10 to 25 rows from the inputs and mark them as a proposal to confirm.

## Method

1. Use these meanings and state them in the output: Responsible does the work; Accountable owns the result, approves
   it and answers for it; Consulted gives input before the work is done (two-way); Informed is told after (one-way).
2. Write rows at a useful level: deliverables or decisions someone could be accountable for ("Approve the supplier
   contract"), not tasks too small to matter or phases too broad to own. Between 10 and 30 rows is typical.
3. Assign exactly one A per row. If two roles claim it, split the row into two decisions or push it up to the person
   both report to. The Accountable is usually the most senior role close to the work, not the most senior role on the
   project.
4. Assign at least one R per row. A role may be both A and R for small items; write it as A/R. If nobody is
   Responsible, the work will not happen, so flag it.
5. Keep C and I small. Consult only those whose input changes the result; inform only those who must act on or know
   the outcome. Flag any row with more than three C (it will be slow) or where everyone is I (nobody filters).
6. Check the columns: a role with many A cells may be a bottleneck; a role with no R or A may not be needed in the
   project; a role with many R cells may be overloaded. Compare with the people's actual time.
7. Check the decisions: every decision with real consequences (budget, scope, go-live, hiring) has its A; nobody
   outside the team holds an A for work the team does without knowing it.
8. List the issues found and the proposed resolutions, then ask each Accountable to confirm their rows before the
   matrix is shared.

## Quality checks

- [ ] Every row has exactly one A.
- [ ] Every row has at least one R (or A/R).
- [ ] Rows with more than three C, or with no R, are flagged.
- [ ] Each role's column has been checked for bottlenecks and overload.
- [ ] The R, A, C and I meanings are stated with the matrix.
- [ ] Roles are used instead of names, or the choice of names is deliberate and noted.
- [ ] Every issue found has a proposed resolution and an owner.

## Output format

```markdown
# RACI: ‹project or process›

R = does the work · A = owns the result and approves (one per row) · C = consulted before · I = informed after

| Deliverable or decision | ‹Role 1› | ‹Role 2› | ‹Role 3› | ‹Role 4› | ‹Role 5› |
|-------------------------|----------|----------|----------|----------|----------|
| ‹row› | A/R | C | I | | |
| ‹row› | I | A | R | C | |

## Column check
| Role | A count | R count | Note |
|------|---------|---------|------|
| ‹role› | ‹n› | ‹n› | ‹bottleneck, overloaded, not needed, fine› |

## Issues found
| Row | Issue | Proposed resolution | Owner |
|-----|-------|---------------------|-------|
| ‹row› | ‹no R, two claimants for A, too many C› | ‹resolution› | ‹role› |

## To confirm
- ‹Accountable role›: confirm rows ‹list› by ‹date›
```
