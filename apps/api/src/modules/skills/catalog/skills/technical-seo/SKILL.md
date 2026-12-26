---
name: technical-seo
description: Diagnoses and specifies fixes for crawlability, robots.txt and sitemap rules, canonicals, redirects, speed and rendering, written as tickets developers can implement and verify; use it for technical issues, migrations or a new platform.
version: 1.0.0
---

# Technical SEO

Diagnoses the technical layer that decides whether search engines can crawl, render and index a site, and writes each
fix as a ticket a developer can implement and verify.

## When to use

- The SEO audit skill found crawl, index, redirect or speed problems that need a precise fix.
- Before and after a migration (new domain, new platform, new URL structure) or a switch to a script-rendered front end.
- Many pages are excluded from the index, duplicated, or slow on mobile.
- Not for content and links across the site: use the SEO audit skill. Not for one page's copy: use the on-page SEO skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The site (‹your domain›), its platform or framework, and whether pages are rendered on the server or in the browser.
2. The contents of robots.txt and the sitemap index (or the list of sitemaps).
3. A crawl export or a sample of affected page paths with their status codes, canonicals and indexing state.
4. The console's indexing and speed reports, described or pasted as text.
5. Any planned change: a migration date, a new template, a new language version.

If only some data is available, diagnose with it and list the exact checks a developer should run for the rest.

## Method

1. Crawlability. Read robots.txt line by line: a disallow rule stops crawling but does not remove a page from the
   index, and a blocked page cannot show its noindex tag. Never block the scripts, styles or images needed to render.
   Block only true crawl traps (internal search results, endless filter combinations, session parameters) and name the
   pattern for each rule.
2. Sitemaps. List only canonical, indexable pages that return a 200 status; no redirects, errors or noindex pages. Keep
   each sitemap file under 50,000 entries and 50 MB uncompressed, split by section so index rates can be read per
   section, use real last-modified dates and reference the sitemap index in robots.txt.
3. Canonicals. Every indexable page points its canonical to itself with the full address. Duplicates (parameters,
   tracking tags, sort orders, print versions, letter case, trailing slash variants) point to the preferred version.
   Never combine noindex with a canonical to another page, and never canonicalise paginated pages to page one when they
   list different items.
4. Redirects. Permanent moves use a permanent (301 or 308) redirect straight to the final address: one hop, no chains,
   no loops. Map old pages to the closest equivalent, not to the home page. Internal links must point to final
   addresses. For a migration, build the full old-to-new map before launch and test every row after.
5. Status codes. Removed pages return 404 or 410, not a 200 page saying "not found" (a soft error). Server errors
   (5xx) above a few percent of crawled pages slow crawling and need an infrastructure fix.
6. Rendering. Compare the page as served with the rendered page: main content, links and metadata must be present in
   the served version or reliably after rendering. Links must be real anchor elements with an address, not click
   handlers. Avoid content that appears only after scrolling or a click.
7. Speed and stability. Read field data at the 75th percentile of real users per template: largest contentful paint
   at or under 2.5 seconds, interaction to next paint at or under 200 milliseconds, cumulative layout shift at or under
   0.1. Typical fixes: size and compress the main image and load it early, defer non-critical scripts, reserve space
   for images and ads, cut third-party tags, cache at the edge.
8. International and mobile. Language versions carry reciprocal hreflang annotations including a self-reference and an
   x-default where useful; the mobile version holds the same content and structured data as the desktop one.
9. Write tickets. Each ticket: the problem, the evidence, the pages or pattern affected, the exact expected behaviour,
   how to test it, and the priority (blocks indexing, harms many pages, or polish).

## Quality checks

- [ ] Every robots.txt rule proposed names the pattern it blocks and the reason, and none blocks rendering resources.
- [ ] Sitemaps contain only canonical, indexable, 200-status pages, and that rule is stated in the ticket.
- [ ] Redirect fixes resolve to the final address in one hop; no chain or loop is left in the map.
- [ ] Speed findings use field data per template where available and say when only lab data was used.
- [ ] Each ticket has a testable expected result a developer can check without an SEO specialist.
- [ ] Migration work includes a pre-launch map, a launch-day check and a check two to four weeks later.
- [ ] Paths are written as page paths or patterns, and file names such as robots.txt and sitemap.xml are given plainly.

## Output format

```markdown
# Technical SEO - ‹site› - ‹date›

## Summary
‹Three lines: what blocks indexing, what harms many pages, what is polish.›

## Tickets
### ‹T1: short problem title›
- Priority: ‹blocks indexing / many pages / polish›
- Evidence: ‹what was seen, count of pages›
- Affected: ‹page paths or pattern›
- Expected behaviour: ‹exact rule, status code, canonical target or threshold›
- How to test: ‹check and expected result›

## Reference rules
| Area | Rule for this site |
|------|--------------------|
| robots.txt | ‹rules with reasons› |
| Sitemaps | ‹split and contents› |
| Canonicals | ‹rule› |
| Redirects | ‹rule› |
| Speed targets | ‹per template› |

## Checks still to run
- ‹check› - ‹why it was not possible now›
```
