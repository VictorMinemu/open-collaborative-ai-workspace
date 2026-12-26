---
name: data-quality-check
description: Checks a data set for completeness, validity, uniqueness, timeliness and consistency, and returns an issues log with severity, impact and owner; use it before trusting a data set for analysis, reporting or a migration.
version: 1.0.0
---

# Data quality check

Assesses whether a table, an extract or a pipeline output is fit for its intended use, along five dimensions, and
returns the checks run, what failed with counts and examples, the impact on the intended use, and an issues log with
owners.

## When to use

- Before an important analysis, a board or regulatory report, a model training run, or a data migration.
- When a number looks wrong and the data, not the logic, is the suspect.
- When a new source or pipeline is introduced and needs acceptance checks.
- Not for scoping the analysis itself: the analysis plan skill fits that. Not for writing the queries that compute a
  metric: use the SQL query skill; this skill checks the data those queries read.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The data set: table or extract, its grain, and a sample of rows or the schema.
2. The intended use: the report, analysis or system that will rely on it.
3. The expected rules: required fields, allowed values, keys, ranges, relationships to other tables.
4. The expected freshness and volume (rows per day, update schedule).
5. A trusted reference to reconcile against, such as a finance total or a source system count.

If rules are not documented, infer them from the column names, the sample and the intended use, list them as assumed
rules, and ask the data owner to confirm the ones that matter most.

## Method

1. Fix the context: the grain (what one row is), the primary key, the time column, and the intended use. Severity is
   judged against that use; a missing middle name is trivial for revenue reporting and serious for identity matching.
2. Completeness. Count rows against the expected volume per period (look for missing days and sudden drops), and count
   nulls or blanks per required column. Distinguish a truly unknown value from a default that hides it (zero,
   "unknown", a placeholder date such as the first of January of year one).
3. Validity. Check each column against its rule: type and format (dates parse, codes match the allowed list), ranges
   (no negative quantities, ages within plausible bounds, prices within expected limits), and referential integrity
   (every foreign key exists in its parent table). Report failing counts and three to five example keys, never full
   personal records.
4. Uniqueness. Count duplicates on the primary key, then on the natural key (the same order arriving twice under two
   ids). Explain the source of duplicates when visible: retries, late corrections, merges of systems.
5. Timeliness. Compare the latest timestamp with the expected freshness, and measure the lag between the event time
   and the load time. Flag recent periods that are still incomplete so nobody reads a drop that is only late data.
6. Consistency. Reconcile totals with the trusted reference (row counts, sums of amounts) and state the difference in
   absolute and percentage terms; check that the same fact agrees across tables (order status against shipment
   status) and over time (sudden shifts in a category's share often mean a definition or mapping change).
7. Rate each issue: Critical (blocks the intended use or produces a wrong decision), Major (needs a fix or a documented
   adjustment), Minor (cosmetic or negligible for this use). Quantify the impact on the output where possible ("net
   revenue overstated by about 2 percent through duplicate orders").
8. Write the issues log with the probable cause, the owner (usually the source system or pipeline owner), a workaround
   for the current use, and a suggested permanent fix, such as an automated check that runs on every load.
9. Give a verdict for the intended use: fit, fit with stated adjustments, or not fit, and what would change it.

## Quality checks

- [ ] Grain, key, time column and intended use are stated before any check.
- [ ] All five dimensions were checked, or the reason one was skipped is given.
- [ ] Every failed check has a count, a rate and a few example keys, with no personal data copied out.
- [ ] Hidden defaults (zeros, placeholders, "unknown") are distinguished from real values.
- [ ] Totals are reconciled with a trusted reference, or the absence of one is noted.
- [ ] Each issue has a severity tied to the intended use, an owner and a workaround.
- [ ] The verdict states fit, fit with adjustments, or not fit.

## Output format

```markdown
# Data quality check - ‹data set› - ‹date›

**Grain:** ‹one row per …› · **Key:** ‹columns› · **Rows checked:** ‹n› · **Period:** ‹range›
**Intended use:** ‹report, analysis, migration›

## Summary
‹Verdict: fit / fit with adjustments / not fit› - ‹one or two lines on the main issues›

## Checks
| Dimension | Check | Result | Pass |
|-----------|-------|--------|------|
| Completeness | ‹rows per day vs expected› | ‹…› | ‹yes/no› |
| Validity | ‹rule› | ‹failing count and rate› | ‹yes/no› |
| Uniqueness | ‹duplicates on key› | ‹…› | ‹yes/no› |
| Timeliness | ‹latest timestamp vs expected› | ‹…› | ‹yes/no› |
| Consistency | ‹total vs reference› | ‹difference, %› | ‹yes/no› |

## Issues log
| # | Issue | Severity | Impact on use | Probable cause | Owner | Workaround | Permanent fix |
|---|-------|----------|---------------|----------------|-------|------------|---------------|
| 1 | ‹…› | ‹Critical / Major / Minor› | ‹…› | ‹…› | ‹…› | ‹…› | ‹…› |

## Assumed rules to confirm
- ‹rule›, confirm with ‹data owner›
```
