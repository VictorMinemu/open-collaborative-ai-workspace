---
name: paid-campaign-plan
description: Builds a paid media plan from a goal and a target cost per result, covering audience, platform choice by intent, account structure, budget pacing, bidding and the KPIs to read each week; use it before launching or rebuilding a campaign.
version: 1.0.0
---

# Paid campaign plan

Builds a plan for a paid campaign that can be launched and judged: the goal and the cost it may reach, who to target,
which platforms fit the audience's intent, how the account is structured, how budget is paced, how bids are set and
which numbers decide whether to scale, fix or stop.

## When to use

- Launching a new campaign, entering a new market or platform, or rebuilding an account that grew without structure.
- A quarter or budget review where spend must be split across platforms.
- Not for writing the ads themselves: use the ad copy skill. Not for the page the ads send traffic to: use the landing
  page conversion skill. Not for measurement setup: the tracking plan skill defines the conversions this plan relies on.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The goal (sales, qualified leads, sign-ups, app installs, awareness) and what one result is worth: average order
   value or the value of a lead after the sales conversion rate.
2. The budget for the period and whether it is fixed or can grow if results are good.
3. The audience: who buys, where, their problem, and whether they already search for the solution.
4. History: past campaigns, their cost per result and conversion rate, and the conversion tracking in place.
5. Constraints: markets, languages, regulated categories, brand rules, launch date.

If the value of a result is unknown, derive a ceiling from margin (the cost per result the business can afford and
still profit) and state it as an assumption.

## Method

1. Set the target. Turn the goal into one primary KPI with a ceiling: target cost per acquisition, or target return on
   ad spend (revenue divided by spend). Example: a lead worth 400 that closes at 10 percent is worth 40, so a target
   cost per lead of 25 to 30 leaves margin. Name one secondary signal that shows quality (qualified rate, refund rate).
2. Choose platforms by intent. Demand that already exists (people search for the solution) goes first to search ads,
   where intent is highest. Demand that must be created (people do not know the solution exists) goes to social feed
   or video ads with interest or lookalike audiences. Business buyers with a defined job title go to professional
   network ads, at a higher cost per click. Start with one or two platforms; spreading a small budget thin starves
   every learning phase.
3. Check the budget is enough to learn. A platform's automated bidding usually needs tens of conversions per campaign
   per week (often cited as 30 to 50, check the platform's current guidance). If the budget cannot buy that many at the
   target cost, optimise for an earlier event (lead started, add to cart) or consolidate campaigns.
4. Structure the account. Few campaigns, each with one goal and one budget; split only where budget, bid target,
   geography or message genuinely differ (brand versus non-brand search, prospecting versus retargeting). Group
   keywords or audiences by theme so each group gets its own ads and landing page. Use a naming convention with
   platform, goal, audience, geography and date.
5. Allocate and pace. Typical starting split: 60 to 70 percent on proven or highest-intent campaigns, 20 to 30 percent
   on prospecting, about 10 percent on tests. Pace daily budgets to spend evenly; watch for campaigns limited by budget
   (losing impressions they would win) and for early-month overspend. Do not change budgets by more than about 20
   percent at a time on automated campaigns.
6. Set bidding. Begin with a strategy that maximises conversions or clicks to collect data, then move to a target cost
   or return once a campaign has enough conversions. Set the target near the actual recent cost, then tighten
   gradually. Exclude existing customers and converters when the goal is new business.
7. Plan the readouts. Weekly: spend against plan, cost per result, conversion rate, impression share or frequency.
   Every two to four weeks: decide scale (below target and stable), fix (above target with a clear cause) or pause
   (above target after the fix). Judge creative fatigue by rising frequency with a falling click-through rate.

## Quality checks

- [ ] The plan has one primary KPI with a numeric target derived from the value of a result.
- [ ] Each platform choice is justified by the audience's intent and budget, not by habit.
- [ ] Budget per campaign can buy enough conversions to learn, or the plan optimises for an earlier event.
- [ ] The structure splits campaigns only for a real difference in budget, target, geography or message.
- [ ] Conversion tracking needed for bidding is named, and launch waits until it is confirmed working.
- [ ] Scale, fix and pause rules are written with thresholds before launch.
- [ ] Platform limits and minimums are stated as current at writing and flagged to check before launch.

## Output format

```markdown
# Paid campaign plan - ‹campaign› - ‹period›

## Goal
- Primary KPI: ‹CPA or ROAS› target ‹value› (value of one result: ‹value›, how derived: ‹one line›)
- Quality signal: ‹metric›

## Audience and platforms
| Platform type | Why (intent) | Audience | Share of budget |
|---------------|--------------|----------|-----------------|
| ‹search, social feed, video, professional network› | ‹reason› | ‹targeting› | ‹percent› |

## Structure
| Campaign | Goal | Ad groups or audiences | Landing page | Daily budget | Bidding |
|----------|------|------------------------|--------------|--------------|---------|
| ‹name per convention› | ‹goal› | ‹themes› | ‹page› | ‹amount› | ‹strategy and target› |

## Pacing and tests
- Monthly budget ‹amount›, expected conversions ‹range›
- Tests this period: ‹test› (‹share of budget›)

## Readouts and rules
- Weekly: ‹metrics›
- Scale when: ‹rule› - Fix when: ‹rule› - Pause when: ‹rule›

## Before launch
- [ ] Conversion tracking verified
- [ ] Exclusions set
- [ ] Ads and landing pages approved
```
