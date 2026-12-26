---
name: ad-copy
description: Writes ad variants for search, social, video and professional network placements within each format's character limits, built on distinct angles with headlines, descriptions and a policy check; use it when launching ads or refreshing tired creative.
version: 1.0.0
---

# Ad copy

Writes ad variants that fit each placement's limits and test real differences: several angles, headlines and
descriptions per angle, and a check against common advertising policies before anything is uploaded.

## When to use

- Launching a campaign, adding ad groups, or replacing creative whose click-through rate is falling.
- Turning one message into versions for search, social feed, video and professional network placements.
- Not for the campaign's structure or budget: use the paid campaign plan skill. Not for the page after the click: use
  the landing page conversion skill. Not for long-form promotional text: the campaign brief or newsletter skills fit
  better.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The product or offer, its price or price model, and the action wanted after the click.
2. The audience and, for search, the keywords or theme of the ad group.
3. The platforms and formats needed.
4. Proof and differentiators that may be claimed: numbers, ratings, guarantees, awards, free trial terms.
5. Words and claims to avoid (brand rules, legal limits, regulated category).

If proof is not supplied, write claims that describe the product's features and leave a ‹proof› placeholder rather
than inventing a number.

## Method

1. Pick three to five angles, each a different reason to click: the outcome ("Close the month in two days"), the pain
   ("Tired of spreadsheet errors?"), proof ("Rated 4.8 by ‹n› teams"), the offer ("First month free"), the objection
   answered ("No setup fee, cancel anytime"), the audience ("Built for clinics"). Variants that only swap synonyms
   teach nothing.
2. Respect the limits of each format. Common limits at the time of writing, to be checked in each platform before
   upload: search responsive ads take up to 15 headlines of 30 characters and up to 4 descriptions of 90 characters,
   with two display path fields of 15 characters; social feed ads show about 125 characters of primary text before
   truncation and a headline of about 40; professional network ads show about 150 characters of introduction before
   truncation and a headline of about 70. Count characters, including spaces, for every line.
3. Write search headlines so any combination reads well: they are mixed automatically. Cover the keyword theme in two
   or three headlines, benefits in several, proof and offer in others, a call to action in one or two. Do not repeat
   the same phrase across headlines, and pin a headline to a position only when legally or brand-required.
4. Write social and video copy for the scroll: the first line carries the hook and must work alone; then one benefit,
   one proof point and one call to action. For video, write the first three seconds as a visual and a spoken line, and
   assume sound is off, so the key message also appears as on-screen text.
5. Match the landing page. Every promise in the ad must appear on the page it links to, in similar words: price,
   offer, audience.
6. Check policies. Flag claims that need proof (best, number one, guaranteed results), personal attribute targeting in
   copy ("Are you struggling with debt?" implies knowledge of the reader), restricted categories (health, finance,
   alcohol, gambling, politics, employment, housing), excessive capitals or symbols, competitor trademarks in text, and
   before-and-after promises. Rewrite or mark for review.
7. Label variants for the test: angle, format and a short code, so results can be read by angle and not only by ad.

## Quality checks

- [ ] Every line states its character count and fits the stated limit for its format.
- [ ] The variants cover at least three distinct angles, not synonyms of one.
- [ ] Search headlines read correctly in any combination and avoid repeated phrases.
- [ ] No unsupported superlative, invented number or implied knowledge of the reader's personal situation.
- [ ] Every offer or price in the ads also appears on the landing page.
- [ ] Limits are marked as current at writing, to be checked in the platform before upload.
- [ ] Each variant carries a label with angle and format for reading results.

## Output format

```markdown
# Ad copy - ‹campaign or ad group› - ‹date›

Limits below are as known at writing; check them in each platform before upload.

## Angles
1. ‹Angle name›: ‹the reason to click in one line›

## Search responsive ad
| # | Headline | Chars | Angle |
|---|----------|-------|-------|
| 1 | ‹headline› | ‹n›/30 | ‹angle› |

| # | Description | Chars |
|---|-------------|-------|
| 1 | ‹description› | ‹n›/90 |

Display paths: ‹path one› / ‹path two›

## Social feed ad
### ‹Label: angle-format-code›
- Primary text: ‹hook line› ‹benefit› ‹proof› ‹call to action› (‹n› chars, first ‹n› visible)
- Headline: ‹headline› (‹n› chars)
- Visual note: ‹what the image or video shows›

## Policy check
| Line | Issue | Action |
|------|-------|--------|
| ‹line› | ‹claim needs proof, restricted category, other› | ‹rewrite or review› |
```
