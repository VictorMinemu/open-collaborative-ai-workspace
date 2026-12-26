---
name: brand-voice
description: Writes a brand voice guide with three to five voice traits, each with a do and a don't, tone by situation, preferred and banned vocabulary, and before and after rewrites; use it when a brand needs a consistent way of sounding.
version: 1.0.0
---

# Brand voice guide

Produces a guide anyone writing for the brand can apply in minutes: a small set of voice traits with do and don't
examples, how the tone shifts by situation, the vocabulary to use and avoid, and rewrites that show the voice at work.

## When to use

- When a company's copy sounds different on every page, channel or writer.
- When onboarding writers, an agency or an AI assistant that will write for the brand.
- When rebranding, after the positioning is settled (use the positioning skill first if it is not).
- Not for editing a single text for clarity: use the clear writing skill. Not for interface labels and error messages
  only: the interface copy skill goes deeper there.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. Three to six samples of current writing: ones the team likes and ones it dislikes.
2. Who the brand speaks to, and the positioning in a sentence or two.
3. Three adjectives the team wants people to use about the brand, and one they never want to hear.
4. Situations the guide must cover (marketing, support, sales, social, apologies, legal notices).
5. Words or claims that are required, sensitive or banned.

If samples are missing, ask for any public page or email the team wrote; the guide must be anchored in real text.

## Method

1. Read the samples and note what the liked ones share: sentence length, person (we and you), formality, humour,
   jargon, how claims are backed. Note what the disliked ones do instead.
2. Choose three to five traits. Each trait is an adjective with a boundary, because every good trait has a failure
   mode: "confident, not arrogant", "warm, not gushing", "plain, not dull". Fewer traits are easier to remember.
3. For each trait, write what it means in one line, then a do and a don't as real sentences on the same topic, so the
   contrast is visible.
4. Separate voice from tone. Voice stays fixed; tone moves with the reader's state. Map tone on a few dials (formal to
   casual, serious to light, brief to detailed) for each situation: a celebratory launch, a routine update, a frustrated
   customer, an outage, a price increase. Bad news always moves towards serious, brief and direct.
5. Build the vocabulary list: words the brand uses (and why), words it avoids with their replacements, how it names
   its product and features, capitalisation, numbers and dates. Keep it to the terms people actually get wrong.
6. Write three to five before and after rewrites from the person's own samples, each with one line on which trait the
   change applies. These teach faster than any rule.
7. Add a quick test a writer can run on a draft: read it aloud, check it against each trait, and check the reader's
   situation against the tone map.
8. Keep the whole guide short enough to read in five minutes; a long guide is ignored.

## Quality checks

- [ ] There are three to five traits, each with a boundary, a do and a don't on the same topic.
- [ ] The tone map covers at least one difficult situation (complaint, outage or bad news).
- [ ] Every banned word has a replacement.
- [ ] The rewrites come from the person's samples, and each names the trait it applies.
- [ ] The guide itself is written in the voice it describes.
- [ ] No claim in the examples is presented as fact unless the person supplied it.

## Output format

```markdown
# ‹Brand› voice guide

## Who we are talking to
‹One or two lines.›

## Our voice
| Trait | What it means | Do | Don't |
|-------|---------------|----|-------|
| ‹Trait, not its excess› | ‹one line› | "‹sentence›" | "‹sentence›" |

## Tone by situation
| Situation | Formal - casual | Serious - light | Brief - detailed | Note |
|-----------|-----------------|-----------------|------------------|------|

## Vocabulary
| Use | Avoid | Why |
|-----|-------|-----|
Product names: ‹rules› · Capitalisation: ‹rules› · Numbers and dates: ‹rules›

## Before and after
**Before:** ‹original›
**After:** ‹rewrite›
*Applies:* ‹trait›

## Quick test
1. Read it aloud. 2. Check each trait. 3. Match the tone to the reader's situation.
```
