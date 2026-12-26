---
name: meeting-scheduling
description: Works out a meeting time from everyone's constraints and time zones, offers three options with each zone and its offset, drafts the invitation text and sets prep reminders; use it when arranging a meeting across several calendars or countries.
version: 1.0.0
---

# Meeting scheduling

Turns "find a time for these people" into three clear options, an invitation ready to send and the reminders that make
the meeting useful. The person sends the proposal and the invitation; the draft never books or invites on its own.

## When to use

- Arranging a meeting with several busy people, especially across time zones.
- Rescheduling a meeting and offering alternatives politely.
- Proposing times to an external contact on behalf of an executive.
- Not for writing the meeting's agenda: the meeting agenda skill does that. Not for writing up the meeting afterwards:
  use the meeting notes skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. Who must attend, who is optional, and each person's time zone or city.
2. The purpose, length and format (in person with a location, video, phone).
3. The window: the earliest and latest dates, and any deadline the meeting serves.
4. Known constraints: free and busy times, working hours, days to avoid, travel, the executive's preferences (no
   meetings before a certain hour, buffer after long calls).
5. Who sends the invitation and from which calendar.

If a time zone is unknown, ask; never assume one from a name. If free and busy times are unknown, propose options
inside everyone's normal working hours and say they need checking.

## Method

1. Write down each attendee's working hours in their own zone, with the offset from UTC on the meeting dates (for
   example "Lisbon, UTC+00:00", "Singapore, UTC+08:00"). Check whether a daylight saving change falls inside the window,
   because offsets shift by an hour and a recurring meeting will move for someone.
2. Find the overlap of working hours for the required attendees. If there is no overlap, choose whose day stretches,
   rotate the burden for a recurring meeting, and say so openly rather than hiding it in the times.
3. Apply the constraints: required people first, then preferences, buffers and travel time for in-person meetings.
   Avoid the first and last half hour of someone's day and lunch hours when possible.
4. Pick three options on at least two different days, so one conflict does not wipe out the list. Order them by how
   well they suit the most senior or hardest-to-schedule person.
5. Present each option in every attendee's local time with the weekday and the date, because the date can change across
   zones ("Tue 14 ‹month›, 17:00 Sydney is Tue 14, 07:00 London"). Use the 24-hour clock or am and pm consistently.
6. Draft the proposal message: the purpose in one line, the three options, a request to reply with the ones that work,
   and a deadline for answers. Offer to adapt if none fit.
7. Once a time is chosen, draft the invitation: a clear title, the purpose and expected outcome, agenda or a note that
   one will follow, the joining details or address as placeholders, who is required and optional, and any pre-read.
8. Set reminders: a pre-read sent two to three working days before, a confirmation the day before for external or
   senior attendees, and a reminder to whoever presents to prepare. For in-person meetings, add travel and room checks.

## Quality checks

- [ ] Every attendee's zone is named with its UTC offset on the meeting date, including daylight saving changes.
- [ ] All options fall inside the required attendees' working hours, or the stretch is stated.
- [ ] Three options are offered across at least two days.
- [ ] Each option shows the weekday, date and time for every zone involved.
- [ ] The invitation states purpose, outcome, format and joining details or placeholders.
- [ ] Reminders have dates and an owner.
- [ ] Nothing is booked or sent; the person sends the proposal and the invitation.

## Output format

```markdown
## Attendees and zones (on ‹dates›)
| Attendee | Required | City or zone | UTC offset | Working hours (local) |
|----------|----------|--------------|------------|-----------------------|

## Options
| # | ‹Zone A› | ‹Zone B› | ‹Zone C› | Notes |
|---|----------|----------|----------|-------|
| 1 | ‹Weekday date, time› | ‹…› | ‹…› | ‹best for ‹person›› |
| 2 | ‹…› | ‹…› | ‹…› | ‹…› |
| 3 | ‹…› | ‹…› | ‹…› | ‹…› |

## Proposal message
‹Purpose in one line. The three options in the reader's zone. Please reply by ‹date›.›

## Invitation (once chosen)
- **Title:** ‹…›
- **When:** ‹date, time and zone, with offset›
- **Where:** ‹address or joining link placeholder›
- **Purpose and outcome:** ‹…›
- **Agenda or pre-read:** ‹…›
- **Required / optional:** ‹…›

## Reminders
| When | What | Owner |
|------|------|-------|
| ‹2-3 working days before› | Send pre-read | ‹…› |
| ‹Day before› | Confirm with ‹attendee› | ‹…› |
```
