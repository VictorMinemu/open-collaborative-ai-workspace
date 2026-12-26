---
name: account-research
description: Builds a one-page brief on a target company from the sources the person provides, with a snapshot, stated priorities, people to reach by role, recent trigger events and one angle; use it before prospecting or a first call.
version: 1.0.0
---

# Account research

Turns scattered sources about one company into a brief a seller can act on in five minutes: what the company is, what
it says matters this year, who to talk to, what just changed, and the single angle worth opening with.

## When to use

- Before the first outreach to a new account, or before a first call that someone else booked.
- When an existing account changes (new leader, funding, reorganisation) and the plan needs a fresh look.
- When a territory has many accounts and the person needs a quick, comparable brief for each.
- Not for writing the message itself: the cold outreach skill turns this brief into a first message. Not for preparing
  the questions of a booked call: use the discovery call prep skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The company name and the sources available: website text, annual report, press releases, job posts, notes from the
   CRM, a previous email thread.
2. What the person sells, in one or two sentences, and the problem it solves best.
3. The ideal buyer roles (for example operations director, finance lead).
4. Any history with the account: past deals, lost opportunities, current customers there.
5. How deep to go: a quick brief (default) or a full account plan.

If no sources are given, work only from what the person pastes and say clearly which sections stay empty. Never present
a guess about the company as a fact.

## Method

1. Read every source once and tag each fact with where it came from and how recent it is. Drop anything older than
   about 18 months unless it explains the present (a merger, a founding strategy).
2. Write the snapshot in plain facts: what the company does, for whom, rough size (people, locations, revenue band if
   stated), business model and how it makes money. Mark estimates as estimates.
3. Extract stated priorities only from the company's own words: leadership letters, strategy pages, earnings remarks,
   job posts. Quote the phrase briefly and note the source. Three priorities are enough; rank them by how often and how
   recently they appear.
4. List trigger events from the last six months: leadership changes, funding or results, expansion, new products,
   regulation that affects them, hiring sprees in a function. For each, write one line on why it might create a need
   for what the person sells. An event with no plausible link to the offer is left out.
5. Map people by role, not by guesswork: the likely economic buyer, the day-to-day owner of the problem, a possible
   champion and the people who could block (procurement, security, legal). Use names only when a source gives them;
   otherwise write the role and how to find the person.
6. Look for fit and risk: signs the problem exists (job posts for the function, complaints, manual processes
   described), and signs it does not (a competitor just implemented, a hiring freeze). State both.
7. Choose one angle: the intersection of a stated priority, a recent trigger and what the person sells. Write it as one
   sentence a buyer would recognise as their own concern, not as a product claim.
8. End with three next steps, such as the first person to contact, a question to validate the angle, and a gap in the
   research worth filling.

## Quality checks

- [ ] Every fact names its source and is recent enough to matter, or is marked as background.
- [ ] Priorities are in the company's own words, not inferred from the seller's offer.
- [ ] Each trigger event has a one-line link to a possible need, or it has been removed.
- [ ] People are listed by role; no name, email or phone appears unless the person's sources contain it.
- [ ] The angle is one sentence about the customer's concern, not about the product.
- [ ] Gaps and estimates are labelled, so the seller knows what to verify on the first call.
- [ ] The brief fits on one page.

## Output format

```markdown
# Account brief: ‹company› - ‹date›

## Snapshot
- **What they do:** ‹one line›
- **Size:** ‹people, locations, revenue band; mark estimates›
- **Model:** ‹how they make money›
- **History with us:** ‹none, or one line›

## Stated priorities
1. ‹Priority in their words› (‹source, date›)
2. ‹…›
3. ‹…›

## Trigger events (last 6 months)
| Event | Date | Why it may matter for us |
|-------|------|--------------------------|
| ‹event› | ‹date› | ‹one line› |

## People to reach
| Role | Name (if sourced) | Likely stake | How to reach |
|------|-------------------|--------------|--------------|
| Economic buyer | ‹name or "to find"› | ‹stake› | ‹intro, event, direct› |
| Problem owner | ‹…› | ‹…› | ‹…› |
| Possible blocker | ‹…› | ‹…› | ‹…› |

## Fit and risk
- **Signs of fit:** ‹evidence›
- **Signs against:** ‹evidence›

## Angle
‹One sentence the buyer would recognise as their own concern.›

## Next steps
1. ‹Who to contact first and why›
2. ‹Question to validate the angle›
3. ‹Research gap to fill›
```
