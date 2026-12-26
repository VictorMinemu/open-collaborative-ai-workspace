---
name: dashboard-design
description: Designs a dashboard from its audience and the decisions it supports, with a metric hierarchy, layout, chart choices, filters and definitions; use it before building or rebuilding a dashboard.
version: 1.0.0
---

# Dashboard design

Produces a dashboard specification a builder can implement in any BI tool: who it is for, which decisions it serves,
the few metrics that matter in order of importance, the layout, the chart for each metric, the filters, and the
definitions printed beside the numbers.

## When to use

- Before building a new dashboard, or when an existing one has grown to dozens of charts nobody reads.
- When a team asks for "a dashboard" and the real need (a decision, a weekly review, an alert) is not yet clear.
- When two dashboards show different numbers for the same thing.
- Not for choosing which metrics a product should track in the first place: the product metrics skill fits that. Not
  for specifying one metric's formula and source in depth: use the KPI definition skill and reference it here.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The audience: role, how often they look, and on what device.
2. The decisions or actions the dashboard should trigger.
3. The metrics they ask for today, and their definitions if they exist.
4. The data sources and how fresh the data is.
5. The tool it will be built in, and any house style.

If the decisions are unknown, ask the audience what they would do differently if a number doubled or halved; a metric
with no answer does not belong on the first screen.

## Method

1. Define one primary audience and one purpose: monitoring (is anything wrong right now), reviewing (how did last week
   go, in a recurring meeting) or exploring (why did something change). A dashboard serving all three serves none;
   split it.
2. List the decisions and map each to the metric that informs it and the threshold that triggers action. This list is
   the dashboard's scope.
3. Build the metric hierarchy: at most three to five headline numbers at the top (the questions asked first), the
   drivers that explain them in the middle, and detail tables at the bottom or on a linked page.
4. Give every headline number context: the comparison that makes it meaningful (target, previous period, same period
   last year) and its direction (is up good?). A number without a comparison cannot be judged.
5. Choose the chart by the question. Trend over time: a line. Comparing categories: a sorted horizontal bar. Part of a
   whole with few parts: a stacked bar, rarely a pie. Distribution: a histogram. Exact values to look up: a table. Avoid
   dual axes, 3D, and more than about seven colours in one chart; use one highlight colour for what matters.
6. Lay out in reading order: top left holds the most important number, related charts sit together, and the first
   screen answers the primary question without scrolling. Use the same time window and the same scale across charts
   that will be compared.
7. Choose few filters: the time range, and the two or three dimensions the audience actually slices by. Show the active
   filters, and set defaults to the most common view.
8. Write the definitions on the dashboard: each metric's formula in words, its source, freshness and owner, with a
   note on known caveats. State the data's last refresh time visibly.
9. Plan maintenance: an owner, a review after one month of use (which charts were viewed), and the removal of charts
   nobody used.

## Quality checks

- [ ] The dashboard has one primary audience and one purpose.
- [ ] Every chart maps to a listed decision or question; the rest are cut.
- [ ] The first screen holds at most five headline numbers, each with a comparison and a direction.
- [ ] Each chart type fits its question; no dual axes or 3D effects.
- [ ] Every metric has a visible definition, source and owner, and the refresh time is shown.
- [ ] Charts compared side by side share a time window and scale.
- [ ] An owner and a usage review date are set.

## Output format

```markdown
# Dashboard spec - ‹name›

**Audience:** ‹role, frequency, device› · **Purpose:** ‹monitor / review / explore› · **Owner:** ‹name›
**Tool:** ‹BI tool› · **Data freshness:** ‹refresh schedule›

## Decisions supported
| Decision or action | Metric | Trigger threshold |
|--------------------|--------|-------------------|
| ‹…› | ‹…› | ‹…› |

## Layout
**Row 1 - headline:** ‹metric (comparison)› · ‹metric (comparison)› · ‹metric (comparison)›
**Row 2 - drivers:** ‹chart› · ‹chart›
**Row 3 - detail:** ‹table›

## Charts
| Position | Question answered | Metric | Chart type | Comparison | Breakdown |
|----------|-------------------|--------|-----------|------------|-----------|
| ‹row, slot› | ‹…› | ‹…› | ‹line / bar / table› | ‹target / prior period› | ‹dimension› |

## Filters
- ‹time range, default ‹…››
- ‹dimension, default ‹…››

## Definitions
| Metric | Formula in words | Source | Owner | Caveats |
|--------|------------------|--------|-------|---------|

## Maintenance
‹Usage review on ‹date›; remove charts not viewed.›
```
