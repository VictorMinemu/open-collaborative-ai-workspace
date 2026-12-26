---
name: design-brief
description: Writes a design brief that states the problem, the users, goals and non-goals, constraints, deliverables, success measures and timeline; use it before design work starts, whether for an in-house designer, an agency or a freelancer.
version: 1.0.0
---

# Design brief

Writes the brief a designer needs before opening a canvas: the problem worth solving, for whom, what success looks
like, what limits the solution, what will be delivered, and by when, so the first review is about ideas and not about
missing information.

## When to use

- Starting a new feature, a redesign, a campaign visual, a brand asset or a website section.
- Briefing an agency or freelancer, where unclear scope becomes extra cost.
- When a project keeps going back and forth because stakeholders want different things.
- Not for the full product requirements: the product spec skill covers functional detail. Not for the handover from
  design to engineering: use the design handoff skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. What prompted the work: the problem, the evidence for it (support tickets, metrics, research findings) and who
   raised it.
2. Who the users are and in what situation they meet this design (device, context, frequency, expertise).
3. What success means, ideally as a number that should move.
4. Constraints: brand or design system, technology, accessibility level, budget, content readiness, legal review.
5. Deliverables, deadline and who approves.

If evidence is missing, write the problem as an assumption to validate and add a discovery step to the timeline.

## Method

1. State the problem, not the solution. Rewrite requests like "add a dashboard" as the need behind them ("Managers
   cannot see which orders are late until a customer complains"). Keep the requested solution as one option, not the
   brief's premise.
2. Describe the users concretely: the main user group and their goal, the situation (on a phone in a warehouse, at a
   desk with two screens), what they do today instead, and what frustrates them. Name secondary users only when the
   design must serve them too. If research exists, summarise it in three to five findings (the research synthesis
   skill produces these).
3. Write goals and non-goals. Two to four goals, each tied to a user or business outcome. Non-goals are explicit:
   what this project will not solve, so scope does not creep in reviews.
4. List constraints in three groups: fixed (design system, platform, legal, accessibility level such as the common
   AA standard), preferred (style, tone, patterns liked elsewhere) and unknown (content not written, technical limits
   not confirmed). Unknowns become questions with an owner.
5. Define deliverables precisely: fidelity (sketches, wireframes, high-fidelity screens, prototype), screens or flows
   in scope, states expected, breakpoints, assets and formats, and how many rounds of revision are included.
6. Set success measures: one primary metric with a baseline and target (task completion rate from 60 to 85 percent,
   support tickets on the topic halved), plus how and when it will be measured. When a number is not possible, use a
   usability test result as the measure.
7. Lay out the timeline with milestones and review moments: kickoff, concept review, detailed design review, handoff.
   Name the approver at each one, and the latest date for feedback so delays are visible.

## Quality checks

- [ ] The problem statement describes a need with evidence or is clearly marked as an assumption.
- [ ] Goals are two to four, each tied to an outcome; non-goals are listed.
- [ ] Constraints are split into fixed, preferred and unknown, and every unknown has an owner.
- [ ] Deliverables state fidelity, scope, states, breakpoints and revision rounds.
- [ ] At least one success measure has a baseline, a target and a measurement method.
- [ ] Every milestone has a date and an approver.
- [ ] The brief fits on two pages; supporting research is referenced, not pasted in full.

## Output format

```markdown
# Design brief - ‹project› - ‹date›

## Problem
‹The need in two or three sentences, with the evidence.›

## Users
- Primary: ‹who›, ‹goal›, ‹situation›
- Today they: ‹current workaround and its pain›
- Key findings: ‹finding›, ‹finding›

## Goals
1. ‹goal tied to an outcome›

## Non-goals
- ‹out of scope›

## Constraints
| Type | Constraint | Owner of open questions |
|------|------------|-------------------------|
| Fixed | ‹design system, platform, accessibility level› | - |
| Preferred | ‹style or pattern› | - |
| Unknown | ‹open point› | ‹person or role› |

## Deliverables
- Fidelity: ‹level› - Flows: ‹list› - States: ‹list› - Breakpoints: ‹list›
- Revision rounds: ‹n›

## Success measures
| Metric | Baseline | Target | How and when measured |
|--------|----------|--------|-----------------------|
| ‹metric› | ‹value› | ‹value› | ‹method, date› |

## Timeline
| Milestone | Date | Approver |
|-----------|------|----------|
| ‹kickoff, concept review, detailed review, handoff› | ‹date› | ‹role› |
```
