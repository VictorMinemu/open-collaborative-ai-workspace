---
name: inventory-planning
description: Plans stock levels per item from demand and lead times, with safety stock, reorder points, order quantities and a review cadence, explained with the formulas in words; use it to set or reset replenishment rules.
version: 1.0.0
---

# Inventory planning

Sets replenishment rules per item so stock covers demand without tying up cash: average demand and its variability,
supplier lead times, safety stock for a chosen service level, the reorder point, a sensible order quantity, and how
often each item is reviewed.

## When to use

- When stock-outs and overstock happen at the same time on different items.
- When setting up replenishment for new items, a new warehouse or a new supplier.
- When demand or lead times have shifted and the old reorder points no longer work.
- Not for choosing the supplier (use the vendor evaluation skill) or for financial cash planning beyond stock (a
  cash flow forecast does that).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The item list, with at least six to twelve months of demand or sales per week or month.
2. Supplier lead time per item: typical and worst case in the last year.
3. The service level wanted (the share of order cycles without a stock-out), by item class if it differs.
4. Unit cost, cost of placing one order, and the yearly cost of holding stock (often 15 to 30 percent of unit cost).
5. Minimum order quantities, pack sizes and storage limits.

If the service level is unknown, use 95 percent for important items and 90 percent for the rest, and say so. If
demand history is short, use the available weeks and mark the result as provisional.

## Method

1. Classify items by value with an ABC split: A items make up roughly the top 80 percent of yearly consumption value,
   B the next 15 percent, C the last 5 percent. A items get the tightest control and most frequent review.
2. Clean the demand history: remove one-off orders, fill stock-out periods (demand was hidden, not absent) and note
   seasonality or trend. Compute average daily demand and its standard deviation for each item.
3. Measure lead time from order to available stock, not to dispatch. Use the average, and note how much it varies.
4. Compute safety stock in words: the service factor times the standard deviation of daily demand times the square
   root of the lead time in days. The service factor is about 1.28 for 90 percent, 1.65 for 95 percent and 2.33 for
   99 percent. When lead times vary a lot, use the simpler rule: maximum daily demand times maximum lead time, minus
   average daily demand times average lead time.
5. Compute the reorder point: average daily demand times average lead time, plus safety stock. When stock on hand
   plus stock on order falls to this level, order.
6. Choose the order quantity. The economic order quantity is the square root of two times yearly demand times the
   cost of one order, divided by the yearly holding cost of one unit. Round it to pack sizes and minimums, and cap it
   by storage space and shelf life.
7. Worked example with invented figures: an item sells on average 40 units a day with a standard deviation of 12;
   lead time is 10 days; target 95 percent. Safety stock = 1.65 times 12 times the square root of 10 (about 3.16) =
   about 63 units. Reorder point = 40 times 10 plus 63 = 463 units. Yearly demand is about 10,000 units, an order
   costs 50 and holding one unit costs 2 a year: order quantity = square root of (2 times 10,000 times 50 divided by
   2) = about 707, rounded to a 700-unit pallet.
8. Set the review cadence: A items weekly, B items every two weeks, C items monthly; recompute parameters every
   quarter or after any change in supplier, price or demand pattern.
9. Flag exceptions: items below safety stock now, items with more than six months of cover, and items with no
   movement in ninety days for a stock clearance decision.

## Quality checks

- [ ] Every item has average demand, demand variability, lead time and a service level.
- [ ] Demand history was cleaned of one-off orders and stock-out gaps.
- [ ] Safety stock and reorder point follow the formulas and the arithmetic has been rechecked.
- [ ] Order quantities respect pack sizes, minimum order quantities and storage limits.
- [ ] Review cadence differs by ABC class.
- [ ] Items below safety stock, overstocked or not moving are listed as exceptions.

## Output format

```markdown
# Inventory plan: ‹site or category› · as of ‹date›
Service levels: A ‹95›%, B ‹95›%, C ‹90›% · Holding cost: ‹%› a year · Order cost: ‹amount›

## Replenishment rules
| Item | Class | Avg daily demand | Std dev | Lead time (days) | Safety stock | Reorder point | Order quantity | Review |
|------|-------|------------------|---------|------------------|--------------|---------------|----------------|--------|
| ‹item› | A | ‹n› | ‹n› | ‹n› | ‹n› | ‹n› | ‹n› | weekly |

## Exceptions
| Item | Issue | Cover (days) | Action |
|------|-------|--------------|--------|
| ‹item› | below safety stock / overstock / no movement | ‹n› | ‹order now, pause, clear› |

## Assumptions
- ‹service level, cleaned periods, provisional items›

## Next recalculation: ‹date›
```
