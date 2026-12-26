---
name: risk-register
description: Builds or updates a risk register in which each risk has a cause and effect, likelihood and impact on defined scales, a score, an owner, a response and a review date, for projects and operations alike; use it at a kickoff or a periodic review.
version: 1.0.0
---

# Risk register

Builds the risk register a project manager or operations lead keeps: each risk stated as cause, event and effect,
rated on agreed likelihood and impact scales, scored, owned by one person, given a response and a review date, and
reviewed often enough that it stays true.

## When to use

- At a project kickoff, or when starting to run an operation, a site or a service.
- At a regular review (monthly for operations, every status cycle for projects) to update ratings and responses.
- When something went wrong that nobody had listed, to add the risk class that was missing.
- Not for problems already happening: those are issues and belong in the status report or incident process. Not for
  a legal question that needs a decision (use the legal risk memo skill) or for tracking legal obligations (use the
  compliance checklist skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The project or operation, its goals and key dates or service levels.
2. The existing register or the risks people already worry about.
3. The likelihood and impact scales the organisation uses, if any.
4. Who can own risks, by role.
5. How much risk is acceptable: what score needs action, and what must go to leadership.

If there are no scales, use the default five-point scales below and say so.

## Method

1. Gather risks from several angles so the list is not only the obvious ones: scope and requirements, schedule,
   budget, people and skills, suppliers, technology, data and security, safety, legal and regulatory, customers,
   and dependencies on other teams. A short workshop with the people doing the work finds more than one person.
2. Write each risk in three parts: "Because of ‹cause›, ‹event› may happen, which would lead to ‹effect›". A risk
   without a cause cannot be prevented; without an effect it cannot be rated. Split risks that combine two events.
3. Rate likelihood from 1 to 5: rare (under 10 percent), unlikely (10 to 30), possible (30 to 50), likely (50 to 80),
   almost certain (over 80) within the project or the next twelve months.
4. Rate impact from 1 to 5 on the dimension that matters most, with the thresholds written down for this context:
   for example cost (under 1 percent of budget to over 20 percent), delay (days to months), service (minutes to days
   of outage), safety, or reputation. Rate the worst credible effect, not the worst imaginable.
5. Score is likelihood times impact (1 to 25). Default bands: 15 or more high, act now and report to leadership;
   8 to 14 medium, a response with a date; 7 or less low, monitor.
6. Choose a response for each: avoid (change the plan so the risk disappears), reduce (lower likelihood or impact),
   transfer (insurance, contract terms, a supplier who carries it) or accept (with a contingency and a trigger).
   Write the response as actions with dates, and add an early-warning indicator that shows the risk is getting
   closer.
7. Give every risk exactly one owner, a person with the authority to act, by role. A team is not an owner.
8. Rate the residual score after the response, and set a review date: high risks every two weeks, medium monthly,
   low quarterly. Close risks that can no longer happen and keep them in a closed list.
9. Turn the register into a summary: the top five risks by score, new and closed risks since last time, and any
   risk whose score went up.

## Quality checks

- [ ] Every risk is written as cause, event and effect, and none is an issue already happening.
- [ ] Likelihood and impact use the stated scales, with impact thresholds written for this context.
- [ ] Every risk has one owner by role, a response with dated actions and a review date.
- [ ] High risks have an early-warning indicator and are in the summary for leadership.
- [ ] Residual scores are shown next to current scores.
- [ ] The register covers at least five of the listed risk categories, or says why not.

## Output format

```markdown
# Risk register: ‹project or operation› · reviewed ‹date›
Scales: likelihood 1-5, impact 1-5 (‹dimension and thresholds›) · Bands: high 15+, medium 8-14, low 7 or less

## Summary
- Top risks: ‹IDs and one line each›
- New since last review: ‹IDs› · Closed: ‹IDs› · Rising: ‹IDs›

## Register
| ID | Risk (cause, event, effect) | Category | L | I | Score | Owner | Response | Actions and dates | Warning indicator | Residual score | Review by |
|----|-----------------------------|----------|---|---|-------|-------|----------|-------------------|-------------------|----------------|-----------|
| R-01 | Because of ‹cause›, ‹event› may happen, leading to ‹effect› | ‹category› | ‹1-5› | ‹1-5› | ‹n› | ‹role› | reduce | ‹action, date› | ‹signal› | ‹n› | ‹date› |

## Closed risks
| ID | Risk | Closed on | Why |
|----|------|-----------|-----|
```
