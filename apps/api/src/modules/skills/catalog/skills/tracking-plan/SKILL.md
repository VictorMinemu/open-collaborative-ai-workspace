---
name: tracking-plan
description: Writes an analytics tracking plan with the events and properties to collect, a naming convention, the conversions for ad platforms, consent handling and QA steps; use it before building a site, app or campaign whose results must be measured.
version: 1.0.0
---

# Tracking plan

Writes the specification developers implement and marketers rely on: which events are sent, with which properties,
under which naming convention, which of them count as conversions, how consent changes what is collected, and how
the setup is tested before anyone trusts the numbers.

## When to use

- Before launching a site, an app, a new funnel or a paid campaign that needs conversion data for bidding.
- When reports disagree, event names have drifted, or nobody knows what an event means.
- Not for designing dashboards or defining a KPI's formula: the dashboard design and KPI definition skills cover that
  and use this plan as their source. Not for one experiment's metrics: the A/B test design skill names them.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The business questions the data must answer (where do sign-ups come from, where do people drop out, which campaign
   pays back).
2. The key user journey, step by step, on each surface (website, app, emails, offline sales).
3. The tools in use: web or product analytics, a tag manager, ad platforms, a customer database, in words.
4. The markets served and the consent approach in place (a consent banner, categories offered).
5. Events already sent today, if any, so the plan can keep or rename them.

If the journey is not described, draft it from the business model and ask the person to correct it before detailing
events.

## Method

1. Start from questions, not clicks. For each business question, write the decision it supports and the minimum data
   needed. Every event in the plan must serve at least one question; anything else is noise that costs time to keep.
2. Map the journey to events. One event per meaningful step or state change (viewed pricing, started sign-up,
   completed sign-up, started trial, purchased, cancelled), usually 15 to 40 events for a product, fewer for a site.
   Page views are collected automatically and rarely need their own custom events.
3. Fix a naming convention and use it everywhere: object then action in the past tense, lower case with underscores,
   such as `signup_completed`, `plan_selected`, `invoice_paid`. Properties use the same style (`plan_name`,
   `billing_period`). No spaces, no capitals, no dates or values inside names.
4. Define properties. For each event, the properties that explain it, with type, allowed values and an example. Put
   shared context (page, campaign source, device, logged-in state) in global properties instead of repeating them. Do
   not send personal data such as names, email addresses or free-text fields in event properties; use an internal user
   id and keep personal details in the customer database.
5. Mark conversions. Choose a few primary conversions (the outcomes the business pays for) and secondary ones (steps
   that predict them). For ad platforms, send the primary conversion with its value and currency and a unique
   transaction id to avoid counting it twice. Decide how offline outcomes (a closed deal) flow back.
6. Handle consent. Classify each tag and event by purpose (strictly necessary, analytics, advertising). Nothing beyond
   strictly necessary fires before the person agrees; when consent is refused or withdrawn, the corresponding tags stop
   and any modelling is labelled as such in reports. Rules differ by country; the plan records the approach chosen and
   who approved it, not legal advice.
7. Plan QA. For each event: where it fires, how to trigger it, the expected properties and values, and the check in the
   tool's debug or live view. Test on desktop and mobile, with consent given and refused, then compare counts against a
   source of truth (orders in the shop system, sign-ups in the database) within a few percent.
8. Assign ownership and change control: who approves new events, where the plan lives, and a version note for each
   change.

## Quality checks

- [ ] Every event serves a named business question.
- [ ] All event and property names follow the stated convention with no exceptions.
- [ ] Each property has a type, allowed values or a format, and an example.
- [ ] No event property carries personal data such as names, email addresses or free text.
- [ ] Primary conversions have value, currency and a unique id for deduplication.
- [ ] Each tag has a consent category, and the behaviour when consent is refused is described.
- [ ] Each event has a QA step with an expected result and a reconciliation target.

## Output format

```markdown
# Tracking plan - ‹product or site› - version ‹n› - ‹date›

## Questions this plan answers
1. ‹question› - decision it supports: ‹decision›

## Naming convention
- Events: object_action in the past tense, lower case with underscores
- Properties: lower case with underscores

## Global properties
| Property | Type | Values | Example |
|----------|------|--------|---------|
| ‹name› | ‹string, number, boolean› | ‹allowed values› | ‹example› |

## Events
| Event | When it fires | Properties | Conversion | Consent category | Question |
|-------|---------------|------------|------------|------------------|----------|
| ‹signup_completed› | ‹trigger› | ‹plan_name, method› | ‹primary/secondary/no› | ‹analytics› | ‹#› |

## Conversions for ad platforms
| Conversion | Value | Currency | Dedup id | Platforms |
|------------|-------|----------|----------|-----------|
| ‹event› | ‹value source› | ‹currency› | ‹id property› | ‹platform types› |

## QA
| Event | How to trigger | Expected | Checked in | Result |
|-------|----------------|----------|------------|--------|
| ‹event› | ‹steps› | ‹properties and values› | ‹debug view› | ‹pass/fail› |

## Ownership
- Approver for changes: ‹role› - Change log: ‹where›
```
