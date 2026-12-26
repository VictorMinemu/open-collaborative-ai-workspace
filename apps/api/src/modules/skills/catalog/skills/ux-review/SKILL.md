---
name: ux-review
description: Runs a heuristic review of one user flow and reports each finding with its evidence, a severity from cosmetic to blocker and a recommended fix; use it before launch, before a usability test or when a flow underperforms.
version: 1.0.0
---

# UX review

Runs an expert review of one flow, screen by screen, against well-known usability principles, and reports every
problem with the evidence, how severe it is and a fix the team can act on.

## When to use

- Before launching a flow, before paying for a usability test (to remove obvious problems first), or when analytics
  show people dropping out of a step.
- Reviewing a competitor's flow to learn from it.
- Not a substitute for watching real users: a heuristic review finds likely problems, the usability test plan skill
  confirms them. Not for copy alone: the interface copy skill rewrites labels and messages in depth.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The flow and its goal from the user's view (book a table, invite a teammate, pay an invoice).
2. The screens, in order, as screenshots described in text, a prototype walk-through or a written description of each
   step and its states.
3. The users: who they are, how often they do this, on which devices.
4. Any data: drop-off per step, support tickets, session recordings summarised in words.
5. Known constraints that limit fixes (design system, technology, legal text).

If screens are described only partly, review what is there and list the states that could not be checked.

## Method

1. Walk the flow as the user. Write the user's goal and starting point, then go step by step, noting at each screen
   what the user must notice, understand, decide and do. Repeat the walk for a first-time user and a returning one.
2. Check each step against core principles: the system shows where the user is and what is happening; it speaks the
   user's language, not internal terms; the user can undo, go back and leave; similar things look and behave the same;
   errors are prevented before they are reported; options are visible rather than remembered; experts have shortcuts
   without confusing beginners; screens show only what the step needs; error messages explain the problem and the way
   out; help is available where people get stuck.
3. Add the checks heuristics often miss: accessibility (text contrast, focus order, labels on fields and icons, target
   size on touch screens), states (loading, empty, error, success, partial data), mobile layout and long or translated
   content.
4. Record each finding with evidence: the screen and element, what happens, which principle it breaks, and the cost to
   the user (time, error, abandonment). Where data exists, cite it. One finding per problem; repeated issues across
   screens are one finding with a list of places.
5. Rate severity on four levels. Cosmetic: noticed, no effect on completion. Minor: slows the user or causes hesitation.
   Major: frequent errors or a likely drop-out for some users. Blocker: the user cannot complete the goal or makes a
   costly mistake. Base the rating on frequency, impact and whether users can recover.
6. Recommend a fix per finding, concrete enough to design: what to change, and the pattern to use. Where two fixes are
   possible, name the cheaper one first and say what the bigger one would add.
7. Summarise: the count of findings by severity, the three that matter most, and what should be tested with users
   because the review alone cannot settle it.
8. Note what works well, briefly, so it is not lost in the redesign.

## Quality checks

- [ ] The review states the user goal, the user type and the starting point of the flow.
- [ ] Every finding names the screen and element, the evidence and the principle it breaks.
- [ ] Every finding has a severity from the four-level scale and a concrete fix.
- [ ] Accessibility and the loading, empty and error states were checked, or listed as not checkable.
- [ ] Duplicated issues are merged into one finding with all their places.
- [ ] The summary orders findings by severity and names the top three.
- [ ] Findings that need confirmation with users are marked for the usability test.

## Output format

```markdown
# UX review - ‹flow› - ‹date›

## Scope
- User goal: ‹goal› - Users: ‹who, device, frequency›
- Screens reviewed: ‹list› - Not checked: ‹states or screens›

## Summary
- Blockers ‹n›, major ‹n›, minor ‹n›, cosmetic ‹n›
- Top three: ‹finding›, ‹finding›, ‹finding›

## Findings
| # | Screen and element | What happens | Principle | Severity | Evidence | Fix |
|---|--------------------|--------------|-----------|----------|----------|-----|
| 1 | ‹screen, element› | ‹problem› | ‹principle› | ‹blocker/major/minor/cosmetic› | ‹data or observation› | ‹change› |

## What works well
- ‹strength›

## To confirm with users
- ‹question for the usability test›
```
