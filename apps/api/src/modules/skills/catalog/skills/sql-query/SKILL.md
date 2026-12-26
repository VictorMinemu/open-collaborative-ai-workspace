---
name: sql-query
description: Writes a readable SQL query with named common table expressions, checked joins and filters, and a plain explanation of the result and its limits; use it when someone needs numbers or a list from a database.
version: 1.0.0
---

# SQL query

Turns a business question into a SQL query that is correct, readable and explainable: the question and the schema are
clarified first, the query is built in named steps, joins and filters are checked for the classic mistakes, and the
answer comes with what it means and what it does not cover.

## When to use

- When someone needs a number, a list or a breakdown from a relational database or a warehouse.
- When an existing query returns a suspicious result and needs checking or rewriting.
- When a query must be handed over and maintained by someone else.
- Not for scoping a broad investigation with several hypotheses: write an analysis plan first (the analysis plan skill).
  Not for defining what a metric means for the whole company: use the KPI definition skill and then query it here.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The question in plain words, and the decision or report it feeds.
2. The SQL dialect (for example PostgreSQL, MySQL, a cloud warehouse) and the tables involved.
3. The columns and keys of those tables, or a sample of rows.
4. Definitions that matter: what counts as an active customer, a completed order, revenue (with or without tax,
   refunds, discounts).
5. The time window and time zone.

If the schema is unknown, ask for it rather than guess column names; if it cannot be provided, write the query with
`‹table›` and `‹column›` placeholders and say which assumptions they encode.

## Method

1. Restate the question as the result set: one row per what (the grain), which columns, which filters, which time
   window. "One row per country per month, with orders, distinct customers and net revenue, for completed orders in
   the last full twelve months, in UTC." Agreeing on the grain prevents most wrong answers.
2. Inspect the tables' grain and keys before joining. For each table, state what one row is and which columns are
   unique. Joining a one-row-per-order table to a one-row-per-order-line table multiplies order-level amounts.
3. Build the query in named common table expressions, one idea each: filter the base population, aggregate each table
   to the target grain before joining, then join, then compute ratios. Name them for what they hold (completed_orders,
   revenue_by_month), not step1, step2.
4. Check every join: the expected cardinality (one-to-one, one-to-many), the join type (an inner join silently drops
   rows without a match; a left join keeps them with nulls), and conditions on the right-hand table placed in the join
   clause when a left join must stay a left join.
5. Check filters and edge cases: time boundaries as a half-open range (on or after the start, before the end) to avoid
   double-counting midnight; time zone conversion before truncating to a day or month; nulls in filters and in
   averages; status values that changed meaning; test and internal accounts excluded; duplicates in event data.
6. Prefer read-only queries. When a change to data is truly required, show it inside a transaction, with a select that
   counts the affected rows first and the expected count stated, and leave the commit to the person.
7. Validate the result: compare a total with a known figure from another report, spot-check a few rows by hand, check
   that row counts at each step match expectations, and look for impossible values (negative quantities, dates in the
   future).
8. Explain the result in plain words: the answer, the definitions used, the rows excluded and why, and the limits
   (late-arriving data, a recent incomplete period, a definition that differs from another team's report). Mention
   performance only if the query scans large tables; suggest a filter on a partition or an indexed column.

## Quality checks

- [ ] The grain of the result and of every intermediate step is stated.
- [ ] Amounts are aggregated to the target grain before joins that could multiply them.
- [ ] Every join's type and expected cardinality were checked.
- [ ] Time windows are half-open and converted to the stated time zone before truncation.
- [ ] Nulls, duplicates, test accounts and status definitions are handled explicitly.
- [ ] The query is read-only, or any write is wrapped in a transaction with a count check first.
- [ ] The explanation states definitions, exclusions and limits, and one validation against another source.

## Output format

````markdown
**Question:** ‹restated with grain, filters, window, time zone›
**Assumptions:** ‹definitions and anything guessed about the schema›

```sql
with completed_orders as (
    select order_id, customer_id, created_at, net_amount
    from ‹orders table›
    where status = 'completed'
      and created_at >= ‹start›
      and created_at < ‹end›
      and is_test = false
),
monthly as (
    select date_trunc('month', created_at) as month,
           count(*) as orders,
           count(distinct customer_id) as customers,
           sum(net_amount) as net_revenue
    from completed_orders
    group by 1
)
select month, orders, customers, net_revenue,
       net_revenue / nullif(orders, 0) as average_order_value
from monthly
order by month;
```

**Result:** ‹what the numbers say, in one or two sentences›
**Checks run:** ‹total compared with ‹report›, rows spot-checked›
**Limits:** ‹incomplete current month, refunds not deducted, …›
````
