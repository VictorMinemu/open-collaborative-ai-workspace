---
name: roadmap-update
description: Writes a roadmap update in now, next and later horizons with what changed and why, the dependencies, and a short note per audience; use it when priorities shift or at each planning cycle.
version: 1.0.0
---

# Roadmap update

Produces a roadmap people can trust: what the team is doing now, what comes next, what is later, what changed since the
last version and why, the dependencies that could move dates, and a short message tailored to each audience.

## When to use

- At the start of a planning cycle or quarter, or when a priority, a date or a team's capacity changes.
- When sales, support, leadership or other teams keep asking "when will X ship?" and get different answers.
- When an item is dropped or delayed and the change needs explaining before people hear it second-hand.
- Not for deciding the order of the backlog: run the prioritization skill first and bring its ranked list here. Not for
  a weekly project status with red, amber and green: the status report skill fits that.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The current roadmap or backlog, and the previous version if one was shared.
2. The goals or outcomes the roadmap serves this period.
3. What changed and the reason: new evidence, a customer commitment, capacity, a dependency, a strategy shift.
4. The audiences: leadership, sales and customer-facing teams, engineering, customers.
5. Whether dates may be shown, and at what precision.

If no previous version exists, treat this as the baseline and skip the change log. Default to months or quarters for
Next and no dates for Later.

## Method

1. Group items into three horizons. Now: committed, staffed, in progress or starting this cycle. Next: likely within the
   next one or two cycles, scoped but not started. Later: direction, not commitment. An item with no owner or scope
   cannot be in Now.
2. Express each item as an outcome with the problem it solves ("Cut onboarding drop-off for new admins"), and keep the
   feature name in brackets. Outcomes survive scope changes; feature names invite arguments about details.
3. Tie every Now and Next item to one of the period's goals. Items that serve no goal are either missing a goal or
   should move to Later; say which.
4. Match confidence to the horizon. Give Now items a target window (a month or a sprint range), Next items a quarter at
   most, Later items no date. Never show a precise date the team has not committed to.
5. Write the change log against the previous version: added, moved, removed, re-scoped. For each, one line of reason
   with the evidence or trigger. Removed items are named, never silently dropped.
6. List dependencies and risks that could move an item: another team, a vendor, a hire, a regulation, a technical
   unknown. Give each an owner and the date by which it must be resolved.
7. Check capacity: Now should fit the team's real capacity with roughly a fifth left for bugs, support and surprises.
   If it does not, say what moves.
8. Write one short note per audience. Leadership: goals, trade-offs, decisions needed. Customer-facing teams: what they
   may promise, what they must not, and the exact wording for delayed items. Engineering: sequencing and dependencies.
   Customers: themes and Now items only, no internal dates.

## Quality checks

- [ ] Every Now item has an owner, a scope and a target window.
- [ ] Later items carry no dates.
- [ ] Every Now and Next item links to a goal of the period.
- [ ] Every added, moved or removed item has a one-line reason.
- [ ] Dependencies have an owner and a resolve-by date.
- [ ] Customer-facing notes say what may and may not be promised.
- [ ] Now fits capacity with slack left, or the overload is stated.

## Output format

```markdown
# ‹Product or team› roadmap - ‹period›

**Goals this period:** ‹G1›, ‹G2›, ‹G3› · **Updated:** ‹date› · **Owner:** ‹name›

## Now (committed)
| Outcome (feature) | Goal | Owner | Target window |
|-------------------|------|-------|---------------|
| ‹outcome› (‹feature›) | ‹G1› | ‹team› | ‹month or sprints› |

## Next (planned)
| Outcome (feature) | Goal | Expected |
|-------------------|------|----------|
| ‹outcome› | ‹G2› | ‹quarter› |

## Later (direction)
- ‹outcome or theme›

## What changed since ‹previous date›
| Change | Item | Reason |
|--------|------|--------|
| ‹added / moved / removed / re-scoped› | ‹item› | ‹trigger and evidence› |

## Dependencies and risks
| Dependency or risk | Affects | Owner | Resolve by |
|--------------------|---------|-------|-----------|
| ‹…› | ‹item› | ‹name› | ‹date› |

## Notes by audience
- **Leadership:** ‹trade-offs and decisions needed›
- **Sales and support:** ‹what to promise, what not to, wording for delays›
- **Engineering:** ‹sequencing and handoffs›
- **Customers:** ‹themes and Now items, no internal dates›
```
