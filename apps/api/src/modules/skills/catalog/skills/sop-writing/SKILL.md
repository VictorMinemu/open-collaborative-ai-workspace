---
name: sop-writing
description: Writes a standard operating procedure with purpose, scope, roles, numbered steps that each carry a check, the records to keep and a revision history; use it when a recurring task must be done the same way by anyone.
version: 1.0.0
---

# SOP

Writes a standard operating procedure: a document that lets a trained person who has never done the task do it
correctly and the same way every time, with a check after each critical step, the records to keep, and a revision
history that shows what changed and why.

## When to use

- When a recurring task depends on one person's memory, or is done differently by each person.
- When errors, rework or audit findings trace back to a task without written steps.
- When a task is being handed over, outsourced or scaled to a new site or shift.
- Not for stating rules and who must follow them (use the policy drafting skill), for fixing a broken process (use
  the process improvement skill first, then write the SOP for the new way), or for technical incident steps on
  systems (use the runbook skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The task, and what a correct result looks like.
2. How it is done today: a walkthrough, rough notes or a recording transcript from the person who does it best.
3. Who performs it, who checks it and who owns the SOP.
4. Tools, materials, systems and forms involved.
5. Safety, quality or regulatory requirements that apply.

If the current method is only in someone's head, propose questions to ask them while they do the task once, and
draft from the answers.

## Method

1. Fix the boundaries: the trigger that starts the procedure, the output that ends it, and what is out of scope.
   One SOP covers one task; if the steps branch into separate jobs, write separate SOPs and link them.
2. Name the roles by function (operator, reviewer, approver) and what each does. Avoid people's names so the SOP
   survives staff changes.
3. List prerequisites: training needed, tools, materials, access, safety equipment, and conditions to confirm before
   starting.
4. Write the steps as numbered imperative sentences, one action each, in the order performed: "Weigh the sample and
   record the weight on the batch sheet." Put the reason after the action only when it prevents mistakes.
5. After each critical step, add a check: what the person must see, measure or confirm before going on, and what to
   do if it is not right (stop, correct, escalate to a named role). Critical means that an error here causes harm,
   loss or rework later.
6. Put warnings before the step they concern, never after. Use decision points sparingly ("If the reading is above
   ‹limit›, go to step 9"); more than three branches means the SOP should be split.
7. Define the records: what is written down, where, by whom and for how long it is kept. A step that must be proven
   later needs a record.
8. Test it: have someone who has not done the task follow the draft while the expert watches silently. Every
   hesitation is a missing detail; fix it and repeat until the task is done correctly without help.
9. Add document control: SOP number, version, effective date, owner, approver, review date (usually yearly or after
   any incident) and a revision history row for each change.

## Quality checks

- [ ] The trigger, end point and exclusions are stated.
- [ ] Every step is one imperative action, numbered in the order performed.
- [ ] Every critical step has a check and says what to do if it fails.
- [ ] Warnings appear before the steps they concern.
- [ ] Records are defined with where, who and how long.
- [ ] Roles are functions, not names, and the document has an owner, approver and review date.
- [ ] The draft was walked through, or the summary says it still needs a test run.

## Output format

```markdown
# SOP-‹number›: ‹task›
Version ‹n› · Effective ‹date› · Owner: ‹role› · Approved by: ‹role› · Review by: ‹date›

## Purpose
‹What the procedure achieves and why consistency matters.›

## Scope
Starts when: ‹trigger›. Ends when: ‹output›. Excludes: ‹…›.

## Roles
| Role | Responsibility |
|------|----------------|

## Before you start
- ‹training, tools, materials, conditions›

## Procedure
1. ‹Action.›
   Check: ‹what to confirm›. If not: ‹stop, correct, escalate to role›.
2. Warning: ‹hazard or common mistake›.
   ‹Action.›

## Records
| Record | Where | By | Kept for |
|--------|-------|----|----------|

## Related documents
- ‹SOP, policy, form›

## Revision history
| Version | Date | Change | Reason | Approved by |
|---------|------|--------|--------|-------------|
```
