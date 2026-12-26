---
name: landing-page-cro
description: Reviews a landing page for message match with the ad or link that brings visitors, value proposition, friction, proof and form length, then proposes fixes and ranked test ideas; use it for paid or organic pages that convert below target.
version: 1.0.0
---

# Landing page conversion

Reviews one landing page against the traffic that reaches it: does it keep the promise of the ad, search result or
link, is the value clear, what slows people down, what proves the claim, and is the form as short as it can be. Ends
with fixes and ranked test ideas.

## When to use

- A paid campaign gets clicks but few conversions, or an organic page gets visits but few sign-ups.
- Before launching a page for a new campaign, offer or audience.
- Usable by SEO and paid teams alike: for organic traffic, the "ad" is the search result's title and description.
- Not for ranking the page in search: use the on-page SEO skill. Not for designing the experiment in detail: the A/B
  test design skill sizes and schedules the tests this skill proposes.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The page's text and layout, top to bottom (a description or pasted copy is enough), and its single conversion goal.
2. Where visitors come from: the ad copy, the search result text, the email or social post, and the audience targeted.
3. Current numbers if known: visits, conversion rate, and how it splits by device and source.
4. What the offer is (free trial, demo, quote, purchase, download) and what the visitor gives in return.
5. Proof available: customer numbers, reviews, ratings, logos with permission, case results, guarantees.

If no numbers are shared, review from the copy and label the expected effects as judgements, not forecasts.

## Method

1. Message match. Put the source text next to the first screen. The main heading must repeat the promise that earned
   the click in the visitor's words: same offer, same audience, same benefit. A mismatch here is usually the biggest
   loss; fix it before anything else.
2. Value proposition in five seconds. Above the fold, a visitor must understand what this is, who it is for, the main
   outcome and what to do next. Test it by reading only the heading, subheading and button: if those three do not
   answer it, rewrite them. One page, one goal, one primary call to action; secondary links that leave the page compete
   with it.
3. Clarity and friction. List everything that makes the visitor think, wait or worry: jargon, vague benefits, slow
   loading on mobile, pop-ups before reading, unclear price, surprise steps, required account creation, a button label
   that does not say what happens ("Submit" instead of "Get my quote").
4. Proof and risk reversal. Place specific proof near each claim: numbers with context, short testimonials with name and
   role placeholders, ratings with their count, recognisable customer types. Answer the top three objections on the
   page (price, effort to switch, trust) and state the guarantee, cancellation terms or what happens after sending.
5. Form. Keep only the fields needed for the next step; each extra field must earn its place. Ask for the email before
   optional details, use the right input type on mobile, show errors next to the field, and say why sensitive fields are
   asked for. For high-value leads, a two-step form (simple question first) often beats one long form.
6. Mobile and speed. Most paid traffic is on phones: the call to action visible without scrolling, tap targets large
   enough, the page usable in under about three seconds on a mid-range phone.
7. Prioritise fixes and tests. Separate clear fixes (broken message match, a missing price, a failing form) that should
   ship without a test from hypotheses worth testing. Rank tests by expected impact, confidence and effort, and state
   each as "Because ‹observation›, changing ‹element› for ‹audience› will raise ‹metric›".

## Quality checks

- [ ] The source text and the page's main heading are compared side by side, and the verdict on match is explicit.
- [ ] The page has one primary goal and one primary call to action, or the conflict is named.
- [ ] Each friction point names the element, the reason it costs conversions and the fix.
- [ ] Every proof suggestion uses only proof the company actually has; placeholders mark what must be supplied.
- [ ] Form advice lists each field with keep, remove or move.
- [ ] Fixes and test ideas are separated, and each test idea has a hypothesis, a metric and a priority.
- [ ] Expected effects are given as a direction, not as a promised conversion rate.

## Output format

```markdown
# Landing page review - ‹page› - goal: ‹conversion›

## Verdict
‹Three lines: biggest problem, quickest fix, best test.›

## Message match
| Source says | Page says | Match | Fix |
|-------------|-----------|-------|-----|
| ‹ad or result text› | ‹main heading› | ‹yes/partial/no› | ‹rewrite› |

## Above the fold
- Heading: ‹proposed›
- Subheading: ‹proposed›
- Call to action: ‹button label›

## Friction and proof
| Element | Problem | Fix |
|---------|---------|-----|
| ‹element› | ‹problem› | ‹fix› |

## Form
| Field | Keep, remove or move | Reason |
|-------|----------------------|--------|
| ‹field› | ‹decision› | ‹reason› |

## Ship now
- ‹fix›

## Test ideas
| Priority | Hypothesis | Metric | Effort |
|----------|------------|--------|--------|
| 1 | Because ‹observation›, changing ‹element› for ‹audience› will raise ‹metric› | ‹primary metric› | ‹L/M/H› |
```
