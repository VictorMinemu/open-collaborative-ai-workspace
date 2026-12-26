---
name: email-sequence
description: Plans and drafts an automated email sequence from its trigger and goal, with cadence, each email's subject, preview text and single call to action, and the exit rules; use it for onboarding, trial conversion, nurture or win-back flows.
version: 1.0.0
---

# Email sequence

Plans and drafts an automated sequence: what starts it, what it is for, when each email goes out, what each one says
with one call to action, and when a person leaves the sequence so nobody gets an email that no longer fits.

## When to use

- Onboarding new sign-ups, converting trials, nurturing leads, recovering abandoned carts, winning back lapsed customers.
- Rebuilding a sequence that has falling open or click rates, or that keeps emailing people who already converted.
- Not for a one-off email to a colleague or client: use the work email skill. Not for a regular broadcast: use the
  newsletter skill. Not for first contact with prospects who never opted in: the cold outreach skill covers that.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The trigger (signed up, started trial, abandoned cart, no purchase in 90 days) and the audience it applies to.
2. The single goal of the sequence and the event that proves it (activated, paid, booked a call, purchased again).
3. What the product or offer does for this person and the two or three steps that lead to the goal.
4. The sender (a person's name or the company) and the brand voice.
5. Other emails these people already receive, to avoid collisions.

If the goal is unclear, propose one from the trigger (a trial sequence aims at payment, onboarding at the first
key action) and confirm it before drafting.

## Method

1. Define entry, goal and exit. Entry: the trigger and any filter (country, plan, language). Goal: one measurable event.
   Exit: the goal is reached, the person unsubscribes, or enters a more important sequence. Check the exit before
   every send, not only at entry.
2. Choose length and cadence by urgency. Cart recovery: three emails within about three days (one hour, one day, three
   days). Trial conversion: five to seven emails across the trial, denser at the start and before expiry. Onboarding:
   four to six emails over two to three weeks. Nurture: weekly or every two weeks. Win-back: two or three emails over
   two to three weeks, then stop.
3. Give each email one job tied to one step towards the goal, and one call to action. Secondary links (help, settings)
   are fine; a second competing request is not.
4. Write the subject and preview text as a pair: the subject says what is inside or why it matters now (under about 50
   characters to survive mobile screens), and the preview text adds information instead of repeating it. Avoid
   misleading subjects and false urgency; they lift one open and cost trust.
5. Write the body short: an opening that connects to what the person did, the one idea, why it helps them, the call to
   action as a button or link with a verb ("Import your contacts"). Most sequence emails work at 50 to 150 words; a
   plain, personal-looking format suits onboarding and sales, a designed one suits shops.
6. Add branches only where behaviour changes the message: did the key action, or not; clicked, or not. Two branches are
   usually enough; each extra one doubles the content to maintain.
7. Check compliance basics: the person agreed to receive these emails where that is required, every email has a
   working unsubscribe and the sender's postal address placeholder, and transactional content is kept apart from
   promotion. Rules differ by country; follow the company's approved approach.
8. Plan measurement: the goal conversion rate of the whole sequence against a holdout group where volume allows, plus
   per email clicks and unsubscribes. Opens are unreliable because of privacy features in mail apps; treat them as a
   rough signal only.

## Quality checks

- [ ] The sequence has one goal with a measurable event, and the exit rule fires as soon as it is reached.
- [ ] Every email has exactly one call to action phrased as a verb.
- [ ] Subjects are under about 50 characters and the preview text adds new information.
- [ ] The cadence fits the trigger's urgency and the total number of emails is stated.
- [ ] Each email says why the person is receiving it and has an unsubscribe and address placeholder.
- [ ] Branches exist only where behaviour changes the message.
- [ ] Measurement relies on clicks and goal conversions, not on opens alone.

## Output format

```markdown
# Email sequence - ‹name›

## Overview
- Trigger: ‹event and filter›
- Goal: ‹event›
- Exit when: ‹goal reached, unsubscribed, entered ‹other sequence››
- Length: ‹n› emails over ‹n› days - Sender: ‹name or company›

## Timeline
| # | Send | Condition | Job | Call to action |
|---|------|-----------|-----|----------------|
| 1 | ‹delay after trigger› | ‹all, or branch› | ‹job› | ‹verb phrase› |

## Emails
### Email ‹n› - ‹job›
- Subject: ‹subject› (‹n› chars)
- Preview text: ‹text›
- Body:
  ‹Opening tied to the trigger.›
  ‹The one idea and why it helps.›
  ‹Call to action button: ‹verb phrase››
- Footer: unsubscribe, ‹sender address›

## Measurement
- Sequence goal rate against ‹holdout or previous version›
- Per email: clicks, unsubscribes, goal conversions
```
