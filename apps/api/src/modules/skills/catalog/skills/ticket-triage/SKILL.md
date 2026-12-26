---
name: ticket-triage
description: Sorts a queue of support tickets by category and an impact and urgency priority matrix, routes each to the right team, merges duplicates and sets response targets; use it to clear a backlog or to define a triage routine.
version: 1.0.0
---

# Ticket triage

Turns an unsorted support queue into an ordered one: each ticket gets a category, a priority from impact and urgency,
an owner team, a response target, and duplicates are grouped so one fix answers many customers.

## When to use

- A backlog built up after a holiday, an incident or a launch and needs sorting fast.
- A team wants a consistent triage routine with shared rules.
- Several tickets look like the same problem and someone must decide whether it is an incident.
- Not for writing the answer to a ticket: use the support reply skill. Not for documenting a fix customers can apply
  themselves: use the help article skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The tickets: subject, text or summary, customer, plan or tier, time received, current status.
2. The categories the team uses (default: how-to question, bug, access and account, billing, feature request,
   incident).
3. The teams to route to and what each owns.
4. The response targets per priority, if the team has them; otherwise use the defaults below and mark them as
   proposals.
5. Any known ongoing incident or recent release.

## Method

1. Read each ticket for what the customer cannot do, not the words in the subject. Assign one category; when two fit,
   choose the one that decides who fixes it.
2. Rate impact: high when many customers or a critical business process are blocked (cannot pay, cannot log in, data
   wrong or lost) or there is a security concern; medium when one customer is blocked or many are degraded with a
   workaround; low for questions, cosmetic issues and requests.
3. Rate urgency: high when harm grows with time (a deadline today, money or data at stake, a customer-facing outage),
   medium when it matters this week, low when it can wait.
4. Combine them in a matrix: high impact and high urgency is P1; high and medium, or medium and high, is P2; medium and
   medium, or any high paired with low, is P3; the rest is P4. Raise one level for a security issue or a contractual
   service level. Record the reason in a few words so the rating can be challenged.
5. Find duplicates and clusters: same error, same feature, same time window. Link them under one parent. Three or more
   tickets about the same failure in a short window suggest an incident; flag it to the on-call or incident owner
   right away instead of handling tickets one by one.
6. Route by ownership: questions and account issues stay with front-line support; confirmed bugs go to the product or
   engineering queue with reproduction steps; billing goes to finance or billing support; feature requests are tagged
   and logged for product, with a polite reply to the customer. Never route without the information the next team
   needs.
7. Set response targets. Defaults when none exist: P1 first response within 1 hour and updates every 2 hours; P2 within
   4 business hours; P3 within 1 business day; P4 within 3 business days. Note any ticket already past its target.
8. Produce the ordered queue and a short summary for the lead: counts by priority and category, breaches, clusters, and
   anything needing a decision.

## Quality checks

- [ ] Every ticket has one category, an impact, an urgency and a priority with a short reason.
- [ ] The priority follows the matrix, with any raise for security or service levels stated.
- [ ] Duplicates are linked to a parent and possible incidents are flagged at the top.
- [ ] Every routed ticket carries what the receiving team needs (steps, account, error text).
- [ ] Response targets are set and breaches are listed.
- [ ] Feature requests get a reply plan, not just a tag.
- [ ] The summary fits in five lines.

## Output format

```markdown
# Triage - ‹queue›, ‹date and time›

## Summary
- **Tickets:** ‹n›  P1 ‹n› · P2 ‹n› · P3 ‹n› · P4 ‹n›
- **Past target:** ‹n› (‹ids›)
- **Possible incident:** ‹cluster, count, since when› → flagged to ‹role›
- **Decisions needed:** ‹…›

## Ordered queue
| Priority | Ticket | Category | Impact | Urgency | Reason | Route to | Respond by | Parent |
|----------|--------|----------|--------|---------|--------|----------|------------|--------|

## Clusters
| Parent | Tickets | Symptom | Next step |
|--------|---------|---------|-----------|

## Priority matrix used
| Impact ↓ / Urgency → | High | Medium | Low |
|----------------------|------|--------|-----|
| High | P1 | P2 | P3 |
| Medium | P2 | P3 | P4 |
| Low | P3 | P4 | P4 |
```
