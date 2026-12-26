---
name: product-launch
description: Plans a product or feature launch with a launch tier chosen by stated criteria, a readiness checklist by function, messaging, a dated timeline and a post-launch review; use it when something new is about to reach customers.
version: 1.0.0
---

# Product launch

Produces a launch plan sized to what is being released: the tier and why, what each function must have ready, the
message, the timeline around launch day and the review that follows.

## When to use

- When a new product, feature, plan or market entry is a few weeks from release.
- When several teams (product, marketing, sales, support, operations) must be ready on the same date.
- Not for a single campaign inside the launch: write it with the campaign brief skill. Not for the customer-facing
  list of changes: use the release notes skill. Settle the positioning first if it is unclear.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What is launching, for whom, and the target date.
2. Whether it changes price, packaging or how customers use the product, and how many customers it affects.
3. The goal of the launch (new customers, upgrades, adoption, retention, press).
4. Teams involved and their owners.
5. Known risks: unfinished parts, capacity limits, dependencies on partners.

If the date is not fixed, plan backwards from a proposed date and mark it as such.

## Method

1. Choose the tier with explicit criteria, so the effort matches the impact:
   - Tier 1: new product, new market, or a change to pricing or to how most customers work. Full plan, external
     announcement, sales and support training, executive involvement.
   - Tier 2: a significant feature for an existing segment. Announcement to customers, enablement for customer-facing
     teams, a few channels.
   - Tier 3: improvements and fixes. Release notes, in-product notice, support briefed.
   When criteria point to different tiers, pick the higher one only if a mistake would be costly for customers.
2. Write the launch goal and its metric (adoption within 30 days, pipeline created, upgrades), with a baseline.
3. Write the messaging core: the problem, who it is for, what it does, the main benefit, three proof points, and what
   it does not do yet. Every team reuses these words; inconsistency starts here.
4. Build the readiness checklist by function, with an owner per line: product (quality bar met, rollout and rollback
   plan), marketing (assets, pages, announcement), sales (pitch, pricing, objection notes), support (help content,
   training, escalation path), operations, finance and legal (billing, terms, claims review).
5. Set go and no-go criteria for the final check, for example: no open critical defects, help content published,
   support trained, billing tested. A launch date is a plan, not a promise; a missed criterion moves the date or the
   tier.
6. Lay out the timeline relative to launch day: internal briefing, early access or beta, readiness review (one week
   before), go or no-go (one to two days before), launch day run sheet, first-week monitoring.
7. Plan launch-day monitoring: who watches sign-ups, errors, support volume and social mentions, and who decides to
   pause.
8. Schedule the post-launch review at 30 days: results against the goal, what customers said, what broke, what to
   repeat.

## Quality checks

- [ ] The tier is justified against stated criteria.
- [ ] Every readiness line has one owner and a due date.
- [ ] Go and no-go criteria are written down before launch week.
- [ ] Messaging states what the release does not do yet.
- [ ] Support has content and an escalation path before customers see the release.
- [ ] Any claim about results, security or comparisons is listed for review.
- [ ] A dated post-launch review with a metric and baseline is in the plan.

## Output format

```markdown
# Launch plan - ‹release name›

**Launch date:** ‹date› · **Tier:** ‹1, 2 or 3› because ‹criteria met› · **Owner:** ‹name›

## Goal
‹Metric, baseline, target, by when.›

## Messaging core
- Problem: ‹…›
- For: ‹…›
- What it does: ‹…›
- Main benefit: ‹…›
- Proof: ‹1›; ‹2›; ‹3›
- Not yet: ‹limits›

## Readiness checklist
| Function | Item | Owner | Due | Status |
|----------|------|-------|-----|--------|

## Go or no-go criteria
- [ ] ‹criterion›

## Timeline
| When | Activity | Owner |
|------|----------|-------|
| Launch minus ‹n› days | ‹…› | ‹…› |

## Launch-day monitoring
‹Signals, who watches, who can pause.›

## Post-launch review (‹date›)
‹Questions to answer and the data to bring.›
```
