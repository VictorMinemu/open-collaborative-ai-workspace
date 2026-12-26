---
name: competitive-analysis
description: Builds a competitive analysis with a competitor grid on chosen criteria, a positioning map, threats and openings, and the strength of the evidence behind each claim.
version: 1.0.0
---

# Competitive analysis

Produces a view of the competitive field a leadership, product or sales team can act on: who the real alternatives
are, how they compare on the criteria buyers use, where each sits on a positioning map, the threats and openings that
follow, and how solid the evidence is for every claim.

## When to use

- Before a strategic plan, a pricing change, a product bet or entering a new segment.
- When a new competitor appears or an existing one moves (new product, funding, price cut).
- To prepare sales teams for head-to-head deals, summarised from this analysis.
- Not for sizing a market: use the market sizing skill. Not for the strategy itself: feed this analysis into the
  strategic plan skill. Not for a single deal's objections: use an objection handling approach.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. Our offer and the segment it targets (who buys, for what job).
2. The competitors to include, or permission to propose them (default: three to six, including one indirect
   alternative and the option of doing nothing or building in-house).
3. The decision this analysis supports (pricing, roadmap, positioning, sales enablement).
4. Sources available: win and loss notes, customer interviews, public pricing pages the person has read, analyst
   notes, sales call notes.
5. Criteria buyers use, if known.

Work only from facts the person provides or confirms. Where knowledge is missing, mark the cell as unknown rather than
filling it from memory, and list what to find out.

## Method

1. Define the field from the buyer's side: list the alternatives a buyer would really consider for the same job,
   including indirect ones (spreadsheets, an agency, an internal team) and doing nothing. Drop companies buyers never
   compare you with, however famous.
2. Choose five to eight criteria that drive buying decisions in this segment (price level, time to value, depth in a
   key feature, integrations, service model, trust and references). Prefer criteria taken from win and loss reasons
   over internal feature lists.
3. Fill the grid: for each competitor and criterion, a short factual note and a relative rating (weaker, similar,
   stronger than us). Never rate without a note behind it.
4. Grade the evidence for every claim: strong (seen directly, several customers said it, published by the competitor),
   medium (one credible source), weak (hearsay, one sales rep, old information). Date each source when possible;
   anything older than a year is at most medium.
5. Draw the positioning map: pick the two criteria that best separate the players and matter most to buyers (not two
   that correlate, such as price and enterprise focus). Place each player and describe the empty or crowded areas.
6. Derive threats and openings: where a competitor is stronger on a criterion buyers weigh heavily, or moving toward
   our position, is a threat; a criterion buyers value that nobody serves well is an opening. For each, give the
   likely impact and how soon.
7. Write implications for the decision named in the inputs: three to five concrete moves, each tied to a finding.
8. List the gaps: the unknowns that would change a conclusion, and how to close them (win and loss interviews, a trial
   of the competitor, customer calls).

## Quality checks

- [ ] The alternatives include at least one indirect option or the do-nothing choice.
- [ ] Every rating in the grid has a note behind it; unknowns are shown as unknown.
- [ ] Every claim carries an evidence grade, and weak evidence never supports a headline conclusion alone.
- [ ] The two map axes are distinct and matter to buyers.
- [ ] Each threat and opening links to a grid finding and states impact and timing.
- [ ] Implications answer the decision named in the inputs.
- [ ] No competitor fact appears that the person did not provide or confirm.

## Output format

```markdown
# Competitive analysis: ‹our offer› in ‹segment› (‹date›)

Decision supported: ‹decision›

## The field
| Alternative | Type | Who it suits best |
|-------------|------|-------------------|
| ‹name› | ‹direct, indirect, do nothing› | ‹buyer› |

## Comparison grid
| Criterion | Us | ‹Competitor A› | ‹Competitor B› |
|-----------|----|----------------|----------------|
| ‹criterion› | ‹note› | ‹note, weaker or similar or stronger, evidence grade› | ‹…› |

## Positioning map
Axes: ‹criterion X› (low to high) and ‹criterion Y› (low to high)
- ‹Player›: ‹quadrant or position›
Crowded: ‹area› · Open: ‹area›

## Threats
| Threat | From | Impact | When | Evidence |
|--------|------|--------|------|----------|
| ‹threat› | ‹player› | ‹low, medium, high› | ‹timing› | ‹grade› |

## Openings
| Opening | Why nobody serves it | Impact | Evidence |
|---------|----------------------|--------|----------|
| ‹opening› | ‹reason› | ‹level› | ‹grade› |

## Implications
1. ‹Move›, because ‹finding›

## Evidence gaps
- ‹Unknown›: close it by ‹method›
```
