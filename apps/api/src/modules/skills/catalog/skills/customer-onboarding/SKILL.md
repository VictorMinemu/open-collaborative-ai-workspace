---
name: customer-onboarding
description: Plans a new customer's onboarding with a kickoff agenda, a success plan, milestones to first value with owners on both sides and a handover to ongoing success; use it as soon as a deal is signed.
version: 1.0.0
---

# Customer onboarding

Plans the first weeks of a new customer so they reach a first measurable result quickly: a kickoff that aligns both
teams, a success plan built on what they bought for, milestones with owners on both sides, and a clean handover when
onboarding ends.

## When to use

- A new customer signed, or an existing one bought a new product or a large expansion.
- An onboarding is drifting and needs a reset with clear milestones.
- Standardising onboarding for a segment so every customer gets the same plan.
- Not for a new employee joining the company: the employee onboarding skill covers that. Not for reviewing a mature
  account: use the customer health review skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What was sold and why: the customer's goals and the success criteria from the sales process.
2. The customer's team: sponsor, project lead, admins, users, and their availability.
3. What setup involves: data migration, integrations, configuration, training, security review.
4. The target time to first value and any hard date on the customer side (a launch, a season).
5. Who on our side is involved: onboarding lead, technical help, the account owner after onboarding.

If no target is given, propose one based on the setup (for example two to four weeks for a self-serve product, six to
twelve for a project with integrations) and mark it as a proposal.

## Method

1. Rebuild the goals from the sales handover before meeting the customer. Write two or three success criteria that are
   measurable and owned by the customer ("first payroll run in the new system by ‹date›"). Note gaps or promises made
   in sales that need checking.
2. Define first value: the earliest moment the customer sees a real result from the product, not the end of setup.
   Everything in the plan is ordered to reach it as early as possible; optional configuration comes after.
3. Prepare the kickoff: introductions and roles, the goals and first value, the plan and milestones, what the customer
   must provide and by when, communication rhythm (a weekly check-in, a shared channel), risks, and agreed next steps.
   Keep it under an hour and send a short pre-read.
4. Build milestones, typically four to six: kickoff, access and setup, data and integrations, training, first value,
   review and handover. Each has a date, an owner on our side, an owner on theirs, and an exit criterion. Customer-side
   tasks are where onboardings stall, so make them as visible as ours.
5. Plan training by role: admins learn configuration, users learn their two or three daily tasks, the sponsor sees
   reporting on the goals. Short sessions close to when people need them beat one long session at the start.
6. Name the risks early: missing data, an unavailable customer lead, security or procurement reviews, competing
   projects. For each, an early warning sign and a response.
7. Track progress weekly against milestones; when one slips by more than a week, agree a new date with the sponsor
   rather than absorbing the delay silently.
8. Close with a handover: results against success criteria, what is left, adoption figures, open issues, and an
   introduction to the ongoing account owner with the next review date.

## Quality checks

- [ ] Success criteria are measurable, dated and owned by the customer.
- [ ] First value is defined and reached before optional setup work.
- [ ] Every milestone has a date, an owner on each side and an exit criterion.
- [ ] Customer-side tasks are listed with dates, not only ours.
- [ ] Training is planned per role and scheduled close to when it is needed.
- [ ] Risks have an early warning sign and a response.
- [ ] The handover reports results against the success criteria and names the next owner.

## Output format

```markdown
# Onboarding plan: ‹customer› - start ‹date›

## Goals and first value
- **Success criteria:** 1. ‹measurable, dated› 2. ‹…›
- **First value:** ‹result› by ‹date›

## People
| Role | Our side | Customer side |
|------|----------|---------------|
| Sponsor | ‹…› | ‹…› |
| Project lead | ‹…› | ‹…› |

## Kickoff agenda (‹length›)
1. ‹Introductions and roles›
2. ‹Goals and first value›
3. ‹Plan, milestones, what you provide›
4. ‹Rhythm, risks, next steps›

## Milestones
| # | Milestone | Exit criterion | Date | Our owner | Their owner |
|---|-----------|----------------|------|-----------|-------------|

## Training
| Audience | Topics | When |
|----------|--------|------|

## Risks
| Risk | Early sign | Response |
|------|------------|----------|

## Handover (at ‹date›)
- **Results vs criteria:** ‹…›
- **Open items:** ‹…›
- **Next owner and review date:** ‹…›
```
