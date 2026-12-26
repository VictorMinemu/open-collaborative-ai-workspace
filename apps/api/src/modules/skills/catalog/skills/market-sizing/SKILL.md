---
name: market-sizing
description: Sizes a market as total, serviceable and obtainable demand, top-down and bottom-up, with every assumption stated and a sensitivity table showing which ones move the answer.
version: 1.0.0
---

# Market sizing

Produces an estimate of the total addressable market (TAM), the serviceable addressable market (SAM) and the
serviceable obtainable market (SOM), built two ways so they can be compared, with each assumption written down and a
sensitivity table on the ones that matter most.

## When to use

- A business plan, investor deck, budget for a new line or decision to enter a segment or country.
- Checking a market figure someone else produced.
- Not for comparing competitors: use the competitive analysis skill. Not for revenue forecasting of an existing
  business: a budget or cash flow forecast fits better. The result feeds the strategic plan or decision memo skills.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The offer and the buyer: who pays, for what, and how (subscription, per unit, per project).
2. The geography and the year the estimate is for.
3. Price points: list price and the realistic average after discounts.
4. Data the person has: counts of potential customers, industry reports they hold, their own customer and pipeline
   numbers, conversion rates.
5. The use of the estimate (investor deck, go or no-go, budget), which sets how conservative to be.

Use only figures the person gives or confirms. Where one is missing, put a clearly labelled assumption with a range,
and list it among the inputs to verify.

## Method

1. Define the unit and the boundary: what exactly is counted (annual spend in a currency, number of units), which
   customers, which geography and year. Most disputes about market size are disputes about the boundary.
2. Top-down: start from a total that someone has measured (spend in a category, number of businesses in a sector) and
   apply filters step by step (share in the target size band, share with the problem, share that buys this kind of
   solution). Write each filter as a percentage with its source or "assumption".
3. Bottom-up: count the potential buyers in the target segment, multiply by the expected annual spend per buyer
   (realistic price times quantity). Build it from the person's own data where possible (average deal size, seats per
   customer). This is usually the more credible figure.
4. Derive the three layers. TAM: everyone who could use the offer at full adoption. SAM: the part the company can
   reach with its current product, channels, languages and geography. SOM: the share it can realistically win in
   three to five years, grounded in capacity (sales reps times deals per rep times deal size) and in comparable win
   rates, not in a round percentage of SAM.
5. Reconcile: compare top-down and bottom-up. If they differ by more than about a factor of two, find the filter or
   price assumption that causes it and say which figure to trust and why.
6. Run the sensitivity: pick the three assumptions with the most uncertainty and impact (typically price, adoption
   rate, number of buyers). Show the SOM at low, base and high values for each, one at a time, and name the one that
   moves the answer most.
7. State the conclusion in one sentence with a range, not a single falsely precise number ("SOM of roughly 4 to 7
   million a year by year three, most sensitive to adoption").
8. List the assumptions to verify first, each with a cheap way to test it (ten customer calls, a pricing page test, a
   count from a directory the person can access).

## Quality checks

- [ ] The unit, geography, year and customer boundary are stated at the top.
- [ ] Both a top-down and a bottom-up figure are shown, with the gap explained.
- [ ] Every number is either sourced from the person's inputs or labelled as an assumption with a range.
- [ ] SOM rests on capacity or comparable win rates, not an arbitrary share.
- [ ] SAM is a subset of TAM and SOM of SAM, in the same unit.
- [ ] The sensitivity table covers at least three assumptions and names the most influential one.
- [ ] The conclusion is a range with its main sensitivity.

## Output format

```markdown
# Market size: ‹offer› for ‹segment›, ‹geography›, ‹year›

Unit: ‹annual spend in currency or units› · Use: ‹investor deck, go or no-go, budget›

## Conclusion
‹One sentence: SOM range, SAM and TAM, the most influential assumption.›

## Top-down
| Step | Value | Source or assumption |
|------|-------|----------------------|
| ‹starting total› | ‹value› | ‹source› |
| × ‹filter› | ‹%› | ‹assumption, range› |
| = ‹result› | ‹value› | |

## Bottom-up
| Driver | Value | Source or assumption |
|--------|-------|----------------------|
| Buyers in segment | ‹count› | ‹source› |
| Annual spend per buyer | ‹amount› | ‹price × quantity› |
| = Market | ‹value› | |

## TAM, SAM, SOM
| Layer | Value | Definition used |
|-------|-------|-----------------|
| TAM | ‹value› | ‹boundary› |
| SAM | ‹value› | ‹reachable part and why› |
| SOM | ‹value› | ‹capacity or win-rate logic› |

Reconciliation: ‹gap between methods and which to trust›

## Sensitivity (SOM)
| Assumption | Low | Base | High | SOM low | SOM high |
|------------|-----|------|------|---------|----------|
| ‹assumption› | ‹value› | ‹value› | ‹value› | ‹value› | ‹value› |

## Assumptions to verify first
1. ‹Assumption›: test by ‹method›
```
