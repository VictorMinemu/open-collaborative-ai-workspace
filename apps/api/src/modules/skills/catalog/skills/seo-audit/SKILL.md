---
name: seo-audit
description: Produces a whole-site SEO audit covering crawling, indexing, content, internal and external links, with every fix ranked by impact and effort; use it before a redesign, after a traffic drop or when taking over a site.
version: 1.0.0
---

# SEO audit

Produces an audit report for a whole site: what search engines can crawl and index, where content and links help or
hurt, and a short list of fixes ranked by impact and effort, so the team knows what to do first.

## When to use

- Taking over a site, planning a redesign or migration, or explaining a drop in organic traffic.
- A yearly health check, or when leadership asks "why are we not ranking?".
- Not for one page: the on-page SEO skill optimises a single page in depth.
- Not for a deep dive on crawl rules, canonicals, redirects or speed alone: the technical SEO skill goes further on
  those and can follow this audit for the issues it surfaces.
- Not for choosing topics: the keyword research skill builds the keyword map this audit only checks against.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The site (‹your domain›), its kind (shop, publisher, software, local business, marketplace) and its main markets
   and languages.
2. What data is available: a crawl export, the search engine's webmaster console (coverage and performance reports),
   web analytics, a backlink export. Work with whatever exists and say what could not be checked.
3. The business goal of organic search: leads, sales, sign-ups, reach.
4. Known events: a migration, a redesign, a platform change, a traffic drop and its date.
5. Who will act on the report (developers, writers, an agency) and their capacity.

If no data is shared, audit from what the person can paste (page source, page lists, report screenshots described in
text) and mark every finding that needs confirmation as "to verify".

## Method

1. Frame the audit. Write down the site's goal, its 10 to 20 most valuable page types or templates and the trend in
   organic clicks over the last 16 months. Work per template, not per URL: one fix to a template fixes thousands of pages.
2. Crawlability. Check that robots.txt does not block pages or the scripts and styles needed to render them, that
   important pages are reachable within three clicks of the home page and that no section is reachable only through
   search boxes, filters or scripts. Flag crawl traps (endless calendars, faceted filters producing millions of URLs).
3. Indexing. Compare three numbers: pages that should rank, pages in the sitemap, pages the console reports as indexed.
   A gap over about 20 percent in either direction is a finding. Sample the excluded reasons: duplicates without a
   chosen canonical, crawled but not indexed (usually thin or duplicate content), soft errors, stray noindex tags.
4. Status codes and redirects. List error pages that still receive internal links or backlinks, redirect chains of two
   or more hops, redirects to irrelevant pages and temporary redirects used for permanent moves.
5. Content. For each template, judge whether pages answer the query better than the current top results: depth,
   originality, freshness, clear authorship and evidence. Find thin pages (little unique text), near-duplicates,
   pages competing for the same query and pages with impressions but a click-through rate far below the site average.
6. Internal links. Check that money pages get links from strong pages, that anchor text describes the target, that
   orphan pages (no internal link) are either linked or retired, and that navigation does not hide key categories.
7. External links. Review the referring-domain trend, the share of links pointing to pages that now return errors
   (reclaim them with redirects) and any pattern of paid or spam links. Do not recommend mass link disavowal unless
   there is a manual action or clear evidence of a paid-link scheme.
8. Experience signals. Note template-level speed (largest contentful paint, interaction to next paint, layout shift at
   the 75th percentile of real users), mobile usability and intrusive pop-ups. Hand deep fixes to the technical SEO work.
9. Prioritise. Score every finding on impact (traffic or revenue at stake: high, medium, low) and effort (hours, days,
   weeks of work). Order quick wins (high impact, low effort) first, then big bets, then fill-ins; drop low-impact,
   high-effort items into an appendix. Give each fix an owner role and a way to confirm it worked.

## Quality checks

- [ ] Every finding names the template or section affected, the evidence and the number of pages concerned.
- [ ] Each fix has an impact rating, an effort rating, an owner role and a measure that confirms it worked.
- [ ] The top of the report holds at most ten priority fixes; the rest sit in an appendix.
- [ ] Findings that could not be verified with the data at hand are labelled "to verify", never stated as fact.
- [ ] No promise of a ranking position or a traffic figure; expected effects are stated as a direction and a range.
- [ ] Indexing numbers (should rank, in sitemap, indexed) are given side by side with their gap.
- [ ] Jargon is explained in a few words the first time, so a non-specialist reader can act on the summary.

## Output format

```markdown
# SEO audit - ‹site› - ‹date›

## Summary
‹Three to five lines: overall health, the biggest risk, the biggest opportunity, the first three fixes.›

## Scope and data
- Data used: ‹crawl, console, analytics, backlinks›
- Not checked: ‹what was missing and why›

## Priority fixes
| # | Fix | Area | Pages affected | Impact | Effort | Owner | How we confirm |
|---|-----|------|----------------|--------|--------|-------|----------------|
| 1 | ‹fix› | ‹crawl, index, content, links, speed› | ‹count or template› | ‹H/M/L› | ‹hours/days/weeks› | ‹role› | ‹metric and date› |

## Findings by area
### Crawlability
- ‹finding›: ‹evidence› (‹pages›)
### Indexing
| Should rank | In sitemap | Indexed | Gap |
|-------------|------------|---------|-----|
| ‹n› | ‹n› | ‹n› | ‹percent› |
### Content
### Internal links
### External links
### Experience and speed

## Appendix: lower-priority items
- ‹item› (‹impact›, ‹effort›)
```

Close with the items marked "to verify" and the data that would settle them.
