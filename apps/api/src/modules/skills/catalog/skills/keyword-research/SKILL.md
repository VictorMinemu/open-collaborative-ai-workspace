---
name: keyword-research
description: Turns seed terms into a keyword map with search intent, difficulty and business value, grouped into clusters with one target page per cluster; use it when planning new content, a new site section or a site structure.
version: 1.0.0
---

# Keyword research

Turns a few seed terms into a keyword map: each query classified by intent, judged on difficulty and business value,
grouped into clusters, and each cluster assigned to exactly one existing or new page.

## When to use

- Planning a content calendar, a new product or service section, or the structure of a new site.
- When several pages compete for the same query and the team needs to decide which one owns it.
- Not for optimising a page that already has its keyword: use the on-page SEO skill.
- Not for a full site health check: use the SEO audit skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. What the business sells or offers, to whom, and in which countries and languages.
2. Three to ten seed terms, plus the words customers use in calls, reviews and support tickets.
3. Any keyword data available: a keyword tool export, the console's search queries report, internal site search
   terms. Without it, work from seed expansion and mark volumes as estimates.
4. The site's current strength: a new site, an established one in a niche, or a large authority in the market.
5. Two or three competitors that rank for the topics wanted.

If the person cannot answer the strength question, assume a modest site and favour lower-difficulty clusters.

## Method

1. Expand the seeds. For each seed, list modifiers by type: problem ("how to fix"), comparison ("vs", "alternative
   to"), price ("cost", "cheap"), audience ("for small teams"), location, and the questions people ask. Add the
   customer's own words; they often reveal queries no tool suggests.
2. Classify intent for every query: informational (learn), commercial investigation (compare before buying),
   transactional (buy or sign up now), navigational (a specific brand or page). When unsure, describe what type of page
   the current top results are; the results show the intent search engines have settled on.
3. Judge difficulty from the results, not from a single score: who ranks (large authorities, niche specialists,
   forums), how well they answer the query and whether a new page could be clearly better. Rate as low, medium or high,
   relative to the site's strength.
4. Judge business value from 0 to 3: 3 = the searcher is ready to buy what the business sells, 2 = close to the offer,
   1 = related education, 0 = off-topic traffic. Volume alone never justifies a target; a 50-search query with value
   3 often beats a 5,000-search query with value 0.
5. Cluster. Put queries in one cluster when the same page could satisfy all of them, which is usually the case when
   their top results overlap heavily. Split a cluster when the intent differs, even if the words look alike
   ("project software" and "project software jobs").
6. Assign one page per cluster. Map each cluster to an existing page if one already ranks or fits, otherwise propose a
   new page with its type (guide, category, product, comparison, tool, landing page). Never assign two pages to one
   cluster; that creates pages competing with each other.
7. Prioritise clusters by value first, then by the ratio of opportunity to difficulty, then by the effort to create or
   update the page. Flag quick wins: queries where the site already appears on positions 5 to 20.

## Quality checks

- [ ] Every query has an intent, a difficulty rating and a value score from 0 to 3.
- [ ] Each cluster maps to exactly one page, and no page owns two clusters with different intents.
- [ ] Volumes are marked as measured or estimated, with the source named in words.
- [ ] The priority list explains its order in one line per cluster.
- [ ] Off-topic or value-0 queries are removed or parked, not counted in totals.
- [ ] Brand terms of competitors are flagged and only targeted with comparison pages that state facts fairly.
- [ ] The map covers each country and language asked for separately; translated keywords are checked, not assumed.

## Output format

```markdown
# Keyword map - ‹topic› - ‹market and language›

## Summary
‹Two to four lines: the clusters with the best value, quick wins, the main gaps against competitors.›

## Clusters
| Priority | Cluster | Main query | Intent | Volume (est. or measured) | Difficulty | Value 0-3 | Page | New or existing |
|----------|---------|------------|--------|---------------------------|------------|-----------|------|-----------------|
| 1 | ‹name› | ‹query› | ‹informational, commercial, transactional, navigational› | ‹n› | ‹L/M/H› | ‹0-3› | ‹page path or proposed title› | ‹new/existing› |

## Cluster details
### ‹Cluster name›
- Queries: ‹query›, ‹query›, ‹query›
- What the top results look like: ‹page types›
- What our page must do better: ‹one or two lines›

## Quick wins
- ‹query› - currently around position ‹n› on ‹page path›: ‹action›

## Parked
- ‹query› - ‹reason›
```

End with what data would change the priorities (for example a keyword tool export or the console queries report).
