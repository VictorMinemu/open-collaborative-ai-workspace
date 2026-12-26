---
name: project-charter
description: Writes a project charter with the purpose, scope in and out, deliverables, milestones, roles, key risks and success criteria, ready for the sponsor to approve before work starts.
version: 1.0.0
---

# Project charter

Produces the one document that authorises a project and keeps it honest: why it exists, what it will and will not
deliver, by when, who does what, the main risks and constraints, and how everyone will know it succeeded.

## When to use

- At the start of any project with more than a handful of people, a budget or a fixed date.
- When a project already running has no agreed scope and keeps growing.
- When a sponsor needs to approve a project before resources are committed.
- Not for deciding whether to do the project at all among alternatives: use the decision memo skill. Not for
  assigning responsibilities in detail: use the RACI matrix skill once the charter is agreed. Not for tracking
  progress: use the status report skill. For a full list of risks, the risk register skill fits better.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The problem or opportunity and the business reason for doing it now.
2. What the project must produce, and anything already ruled out.
3. The deadline or key dates, the budget and the people available.
4. Who sponsors it (the person who owns the outcome and can make trade-offs) and who manages it.
5. Known constraints, dependencies and risks.

If the sponsor is unknown, flag it first: a project without a sponsor has nobody to settle scope disputes. Mark any
other unknown as `‹to confirm›`.

## Method

1. Write the purpose as the business outcome, not the output: "Cut order processing time from three days to one",
   not "Implement a new order system". One or two sentences, with the reason it matters now.
2. Set the scope with two explicit lists. In scope: the deliverables, processes, sites, systems and user groups
   covered. Out of scope: the nearby things people will assume are included (other regions, data migration of old
   records, training beyond the first wave). The out-of-scope list prevents more disputes than any other section.
3. List the deliverables as tangible, checkable things (a working process, a document, a trained team), each with
   its acceptance criterion and the person who accepts it.
4. Set four to eight milestones with dates, each the completion of something verifiable, not an activity ("pilot
   site live" rather than "pilot phase"). Include a decision gate after the riskiest step where the sponsor can
   continue, change or stop.
5. Name the roles: sponsor, project manager, core team members with their time commitment (a percentage of their
   week), key stakeholders consulted, and the approver of changes. One person per role.
6. State the constraints and assumptions (budget ceiling, fixed date, technology, regulations, availability of people)
   and the dependencies on other teams or suppliers, each with an owner.
7. Record the top five risks with likelihood, impact and a first response. Keep the list short here and point to a
   full risk register for anything larger.
8. Write success criteria as measurable outcomes with a target and the date they will be measured, often after the
   project closes ("90% of orders processed within one day, measured three months after go-live").
9. Define the change rule: who may approve changes to scope, budget or dates and above what size each needs the
   sponsor (default: any change of more than 10% to budget or two weeks to a milestone).
10. End with the approval block and the date of the first review.

## Quality checks

- [ ] The purpose states a business outcome and why now, not a solution.
- [ ] The out-of-scope list has at least three items people might wrongly assume are included.
- [ ] Every deliverable has an acceptance criterion and an acceptor.
- [ ] Milestones are dated, verifiable and include at least one decision gate.
- [ ] Each role is held by one named person or role, with time commitments for the core team.
- [ ] Success criteria are measurable, with targets and measurement dates.
- [ ] The change rule and the sponsor's approval are present.

## Output format

```markdown
# Project charter: ‹project name›

**Sponsor:** ‹name or role› · **Project manager:** ‹name or role› · **Version:** ‹n›, ‹date›

## Purpose
‹Business outcome and why now.›

## Scope
**In scope**
- ‹item›
**Out of scope**
- ‹item›

## Deliverables
| Deliverable | Acceptance criterion | Accepted by |
|-------------|----------------------|-------------|
| ‹deliverable› | ‹criterion› | ‹role› |

## Milestones
| Milestone | Date | Decision gate? |
|-----------|------|----------------|
| ‹verifiable milestone› | ‹date› | ‹yes or no› |

## Roles
| Role | Person | Time commitment |
|------|--------|-----------------|
| Sponsor | ‹name› | |
| Project manager | ‹name› | ‹%› |
| ‹Core team role› | ‹name› | ‹%› |
Stakeholders consulted: ‹list›

## Budget, constraints and assumptions
- Budget: ‹amount and what it covers›
- ‹Constraint or assumption›

## Dependencies
| Dependency | On whom | Needed by | Owner |
|------------|---------|-----------|-------|

## Key risks
| Risk | Likelihood | Impact | First response | Owner |
|------|------------|--------|----------------|-------|

## Success criteria
| Measure | Target | Measured on |
|---------|--------|-------------|

## Change control
‹Who approves what size of change.›

## Approval
Approved by ‹sponsor› on ‹date› · First review: ‹date›
```
