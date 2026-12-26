---
name: travel-plan
description: Plans a business trip with a day-by-day itinerary table, a bookings checklist, travel documents to check with the traveller, a budget and contingencies; use it when organising a trip for yourself or an executive.
version: 1.0.0
---

# Travel plan

Prepares everything a business trip needs on one page: the itinerary, what must be booked and by when, which documents
to check, the budget, and what to do if something goes wrong. The traveller or the person organising the trip confirms
and pays for every booking; the plan only lists and compares.

## When to use

- Organising a business trip with meetings in one or more cities.
- Preparing an executive's travel pack before departure.
- Comparing options (routes, timings, hotels) before asking for approval.
- Not for organising an event with many attendees and suppliers: use the event plan skill. Not for fixing a single
  meeting time across zones: use the meeting scheduling skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The purpose, destinations and fixed appointments with their dates, times and addresses or areas.
2. Travel dates and flexibility, and where the traveller starts and ends.
3. The travel policy: class of travel, hotel limits, daily allowance, approval needed, preferred suppliers.
4. The traveller's preferences and needs: seat, diet, accessibility, loyalty programmes (numbers stay with the
   traveller), arrival time limits.
5. The budget, or whether to estimate one.

If the destination's entry rules are relevant, list them as items to check with the traveller and official sources;
never state visa or health requirements as settled facts.

## Method

1. Anchor the trip on the fixed appointments. Work backwards: arrive with a buffer before the first one (at least a
   few hours for a same-day domestic connection, the evening before for an important morning meeting or a long-haul
   flight) and leave enough time after the last one for local transport and check-in.
2. Choose transport by total door-to-door time and reliability, not ticket time alone. For short distances, compare rail
   with air including airport transfers and security. Avoid tight connections on separate tickets; a missed first leg
   can void the second.
3. Pick accommodation near the main appointments or a transport hub, within policy, with a cancellation option while
   plans may change. Note check-in and check-out times against arrival and departure.
4. Build the itinerary day by day in local time, naming the time zone and its offset. Include transfers, meeting
   addresses or areas, contact roles, and free time; mark jet lag effects for large time differences and avoid
   scheduling critical meetings right after a night flight.
5. Make the bookings checklist: each item with options, the recommended choice and why, the deadline to book (fares
   rise, rooms sell out), cancellation terms, and who books and pays. Nothing is marked as booked until the person
   confirms it.
6. List documents to check with the traveller: passport validity (many countries require several months beyond the
   stay), visa or entry authorisation, health documents if any, driving licence, insurance, company letters. Each item
   says "to check", not "not needed".
7. Estimate the budget per category: transport, accommodation, local transport, meals and allowance, other, with a
   contingency of about 10 %. Flag anything over policy for approval.
8. Plan contingencies: what to do if a flight is cancelled or delayed (alternative routes, the latest workable
   connection), lost luggage (essentials in the carry-on), illness, a meeting moved. Include who to call by role and
   where copies of documents are kept.

## Quality checks

- [ ] Every fixed appointment fits the itinerary with a realistic buffer before and after.
- [ ] All times are local, with the time zone and offset named.
- [ ] Each booking has a recommendation, a book-by date, cancellation terms and who books and pays.
- [ ] Documents are listed as items to check with the traveller, never stated as not required.
- [ ] The budget is split by category, includes a contingency and flags anything over policy.
- [ ] Contingencies cover cancellations, delays, lost luggage and a changed meeting.
- [ ] No booking, payment or personal document number appears as done or recorded in the plan.

## Output format

```markdown
# Trip: ‹traveller role› to ‹destinations›, ‹dates›
**Purpose:** ‹…›   **Policy:** ‹class, hotel limit, approval›

## Itinerary
| Day | Local time (zone, offset) | What | Where | Notes |
|-----|---------------------------|------|-------|-------|
| ‹date› | ‹time› | ‹flight, train, meeting, transfer› | ‹area or address placeholder› | ‹…› |

## Bookings checklist
| Item | Options | Recommended and why | Book by | Cancellation | Booked by | Status |
|------|---------|---------------------|---------|--------------|-----------|--------|
| ‹Outbound› | ‹…› | ‹…› | ‹date› | ‹terms› | ‹person› | to confirm |

## Documents to check with the traveller
- [ ] Passport valid until at least ‹date›
- [ ] Visa or entry authorisation for ‹country›: to check
- [ ] Insurance, licence, letters: ‹…›

## Budget
| Category | Estimate | Policy limit | Over? |
|----------|----------|--------------|-------|
| Contingency (about 10 %) | ‹amount› | | |
| **Total** | ‹amount› | | |

## Contingencies
- **Cancelled or delayed flight:** ‹alternative, latest connection›
- **Lost luggage:** ‹…›
- **Meeting moved:** ‹…›
- **Who to call:** ‹roles›
```
