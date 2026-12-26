---
name: ai-search-visibility
description: Reviews how likely answer engines and AI search summaries are to cite a site, rewrites key passages to stand alone, sets out the entity facts to keep consistent and a way to measure citations; use it when AI answers replace clicks.
version: 1.0.0
---

# AI search visibility

Reviews whether answer engines and AI summaries in search can find, understand and cite a site's pages, then gives
passage rewrites, a set of consistent entity facts and a simple way to measure citations over time.

## When to use

- Organic clicks fall while impressions hold, because answers appear above the results.
- Prospects say they found or compared the company through an AI assistant, or never see it there.
- Before writing key pages (pricing, comparisons, definitions, how-to guides) that people ask assistants about.
- Not a replacement for classic search work: answer engines lean on the same crawlable, indexed, trusted pages, so run
  the SEO audit or technical SEO skill first when basics are broken.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The site (‹your domain›), what the company offers, and the questions buyers ask before choosing it.
2. Five to fifteen prompts a buyer might type into an assistant, in their words.
3. The pages meant to answer them (text or page paths).
4. The official facts about the company: name, what it does in one line, founding year, locations, prices or price
   model, key numbers, and where these facts appear outside the site (directories, profiles, review sites).
5. Whether AI crawlers are allowed in robots.txt today, if known.

If prompts are not given, draft them from the offer and the buyer's journey and ask the person to correct them.

## Method

1. Understand the selection. Answer engines retrieve candidate pages, split them into passages and quote or paraphrase
   the passages that answer the prompt most directly from sources they trust. A page wins by having the best
   self-contained passage, not the most keywords. Treat this as a working model, not a guarantee; engines change often
   and none publishes its exact rules.
2. Check access. Confirm the content is in the page as served, not only after scripts run, and that robots.txt does not
   block the crawlers the company wants to be cited by. Blocking is a business choice (training versus citation); write
   it down as a decision for the owner, not a default.
3. Map prompts to passages. For each prompt, find the passage that should answer it. If none exists, that is the first
   gap. If it exists but needs the surrounding page to make sense, it will rarely be quoted.
4. Rewrite passages to stand alone. Lead with the direct answer in one or two sentences, then the supporting detail.
   Repeat the subject by name instead of "it" or "this". Keep one idea per paragraph of 40 to 80 words. Use a question
   as the heading when it mirrors how people ask. Put comparisons and specifications in tables, steps in numbered lists.
5. Add evidence. Specific numbers with their date and source, named methods, first-hand data and a clear author with
   relevant experience make a passage more quotable. Remove unsupported superlatives; engines tend to skip claims
   that read as marketing.
6. Make entity facts consistent. List the facts that identify the company and its products and make them identical on
   the site (about page, footer, structured data for the organisation and products) and on outside profiles the person
   controls. Inconsistent names, prices or descriptions lead to wrong answers.
7. Earn mentions. Assistants also draw on third-party pages: reviews, comparisons, community threads, press. List where
   the company is missing from the sources that the assistants' answers cite today and what would be a legitimate way
   to be included.
8. Measure without promising rankings. Run the same prompt set monthly in each assistant that matters, record whether
   the company is mentioned, cited with a link, described correctly, and which sources are cited instead. Track
   referral visits from assistants in analytics. Report the share of prompts with a correct mention, not a "rank".

## Quality checks

- [ ] Every prompt in the set maps to a passage, or to a gap with a proposed page section.
- [ ] Each rewritten passage answers its prompt in the first two sentences without needing the rest of the page.
- [ ] Numbers in passages have a date and a source named in words.
- [ ] The entity fact sheet has one value per fact, and every place it differs is listed.
- [ ] The crawler access decision is presented as a choice with its trade-off, not changed silently.
- [ ] The report never promises a position, a citation or a traffic figure; it describes likelihood and measurement.
- [ ] Measurement repeats the same prompts in the same way each month so results are comparable.

## Output format

```markdown
# AI search visibility - ‹site› - ‹date›

## Summary
‹Three lines: how often the company appears today, the biggest gap, the first three changes.›

## Access
- Content present as served: ‹yes/no, pages affected›
- AI crawlers in robots.txt: ‹allowed, blocked, mixed› - decision needed: ‹yes/no›

## Prompts and passages
| Prompt | Page | Passage today | Status | Action |
|--------|------|---------------|--------|--------|
| ‹prompt› | ‹page path› | ‹first words or "none"› | ‹quotable, needs rewrite, missing› | ‹action› |

## Rewritten passages
### ‹Question as heading›
‹Direct answer in one or two sentences. Supporting detail with a dated number.›

## Entity fact sheet
| Fact | Official value | Where it differs |
|------|----------------|------------------|
| ‹fact› | ‹value› | ‹place› |

## Third-party sources to pursue
- ‹kind of source› - ‹why it matters› - ‹legitimate way to be included›

## Measurement plan
- Prompt set: ‹n› prompts, run on ‹day› each month in ‹assistants›
- Record: mentioned, cited with a link, described correctly, sources cited instead
```
