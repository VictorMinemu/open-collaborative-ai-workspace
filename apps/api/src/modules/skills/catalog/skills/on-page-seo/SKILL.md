---
name: on-page-seo
description: Optimises one page for its target query with a rewritten title and meta description, heading outline, content gaps, internal links and the structured data type that fits the page; use it when a single page underperforms or before publishing one.
version: 1.0.0
---

# On-page SEO

Optimises one page for one target query: a new title and meta description, a heading outline, the content the page is
missing, the internal links it should give and receive, and the structured data type that fits it.

## When to use

- A page ranks on the second page, has impressions but few clicks, or is about to be published.
- After the keyword research skill has assigned the page its cluster.
- Not for site-wide problems (many pages excluded from the index, slow templates, broken redirects): use the SEO audit
  skill or the technical SEO skill.
- Not for raising sign-ups from paid or direct traffic: the landing page conversion skill covers that.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The page's text (or its draft) and its page path, plus its type: article, category, product, service, local page.
2. The target query and the secondary queries in its cluster.
3. What ranks today for the target query: titles of the top five results, or a description of them.
4. The page's current numbers if known: position, impressions, click-through rate.
5. Related pages on the site that could link to it.

If no target query is given, propose one from the page's content and ask the person to confirm before rewriting.

## Method

1. Check intent fit first. Compare the page type with what ranks: if the results are comparison lists and the page is a
   product page, rewriting the title will not help. Say so and recommend the right page type or another target query.
2. Title. Put the main query or its closest natural form near the start, add one differentiator (year, number, audience,
   benefit) and the brand at the end if space allows. Keep it around 50 to 60 characters so it is not cut off. Write two
   variants. Each page on the site needs a unique title.
3. Meta description. About 140 to 160 characters, stating what the page gives and why to click, with the query once.
   It does not affect ranking directly but drives clicks; search engines may rewrite it when it does not match.
4. Headings. One main heading that matches the promise of the title. Second-level headings follow the questions a
   searcher has, in the order they have them; use the secondary queries where they read naturally. No heading used only
   for keywords.
5. Content gaps. List the subtopics, facts, examples, steps or comparisons the top results cover and the page does not,
   then what none of them offers (first-hand data, a worked example, a clear recommendation). Answer the main question
   in the first paragraph. Add who wrote or reviewed the page and when it was last updated if that matters to trust.
6. Internal links. Name three to five relevant pages that should link to this one with descriptive anchor text, and
   two to five links out of this page to the next step the reader needs. Avoid identical anchors for different targets.
7. Media. Every image gets a descriptive file name and alternative text describing it; compress large images; add a
   table or diagram where the top results show readers want one.
8. Structured data. Pick one main type by page kind: Article or BlogPosting for editorial pages, Product with offers and
   reviews for product pages, LocalBusiness for a location, FAQPage only for genuine question-and-answer content,
   HowTo-style steps where supported, BreadcrumbList on every page with a hierarchy. Mark up only what is visible on the
   page. Check rich result eligibility rules at the time of writing, since they change.
9. Measure. State what to watch: position for the target query, click-through rate and the page's conversions, read
   after four to eight weeks against the previous period.

## Quality checks

- [ ] The page type matches the intent shown by the current results, or the mismatch is stated first.
- [ ] Title variants are under about 60 characters, unique, and include the target query naturally.
- [ ] The meta description is about 140 to 160 characters and states a concrete benefit.
- [ ] Every content gap is specific (a subtopic, a fact, an example), not "add more content".
- [ ] Structured data describes only what a visitor can see on the page.
- [ ] Internal link suggestions name the source page, the anchor text and the reason.
- [ ] No keyword stuffing: the main query appears where it reads naturally, never in every heading.

## Output format

```markdown
# On-page review - ‹page path› - target: ‹query›

## Verdict
‹Two lines: intent fit, the single biggest change.›

## Title and description
- Title A: ‹title› (‹n› characters)
- Title B: ‹title› (‹n› characters)
- Meta description: ‹text› (‹n› characters)

## Heading outline
- H1: ‹heading›
  - H2: ‹heading›
  - H2: ‹heading›

## Content gaps
| Gap | Why it matters | Where to add it |
|-----|----------------|-----------------|
| ‹subtopic or fact› | ‹covered by top results, or a differentiator› | ‹section› |

## Internal links
| From page | Anchor text | To page |
|-----------|-------------|---------|
| ‹page› | ‹anchor› | ‹page› |

## Structured data
- Type: ‹type› - properties to fill: ‹list›

## How we will measure
- ‹metric›, read on ‹date›
```
