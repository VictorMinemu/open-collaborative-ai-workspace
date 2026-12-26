---
name: decision-memo
description: Writes a decision memo that frames one decision, compares the options against stated criteria, recommends one, says how reversible it is and names who decides by when.
version: 1.0.0
---

# Decision memo

Produces a short memo that gets one decision made: the question, the options (including doing nothing), the criteria
and their weights, the trade-offs, a recommendation, how reversible the choice is, and the person who decides by a
date.

## When to use

- A choice between a few defined options: a hire, a vendor, a price change, entering a market, a reorganisation.
- When a discussion has gone round in circles and needs a written frame.
- As the attachment for an approval asked of a board or an executive.
- Not for setting overall direction with many linked choices: use the strategic plan skill. Not for comparing many
  suppliers on detailed requirements: a vendor evaluation fits better.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The decision in one question, and why it must be taken now.
2. The options already on the table.
3. What matters most (cost, speed, risk, customer impact, strategic fit) and any hard constraint.
4. Who decides, who must be consulted, and the deadline.
5. The facts and numbers available for each option.

If the decider is unknown, write `‹decider›` and flag it first: a memo without a decider rarely produces a decision.

## Method

1. Frame the question so it can be answered: "Should we move support to a 24-hour model from next quarter?", not
   "Support strategy". State what happens if no decision is made by the deadline.
2. List two to four options and always include the status quo or "do nothing" as the baseline. If only one option is
   presented, generate at least one real alternative (a smaller version, a delay, a different route) so the
   recommendation is a choice.
3. Agree the criteria before scoring. Use three to six, each defined so it can be judged, with a weight that sums to
   100%. Mark any criterion that is a hard constraint: an option that fails it is out regardless of score.
4. Assess each option against each criterion with facts, a cost estimate and its main risk. Score from 1 to 5 only
   after writing the evidence; the scores support the argument and never replace it.
5. Classify reversibility. A reversible decision (cost of undoing is low, within weeks) deserves speed and a smaller
   memo; an irreversible or costly one deserves more evidence, a pilot or a staged commitment. State the cost and time
   to undo each option.
6. Write the recommendation in the first lines of the memo: the option, the two strongest reasons and the biggest
   risk with its mitigation. Show the strongest argument for the runner-up honestly.
7. Name the decider, the people consulted with their position if known, the decision date and what happens next once
   decided (first step, owner, review date).
8. Add the conditions under which the decision should be revisited ("if the pilot conversion is below 3% after eight
   weeks").

## Quality checks

- [ ] The question is one decision, answerable yes or no or by choosing an option.
- [ ] The options include the status quo and at least one real alternative.
- [ ] Criteria and weights are stated before the scores; hard constraints are marked.
- [ ] Every score has evidence written next to it.
- [ ] Reversibility is stated with the cost and time to undo.
- [ ] The recommendation is in the first lines and the runner-up's best argument is shown.
- [ ] A named decider and a decision date are present, or flagged as missing.

## Output format

```markdown
# Decision: ‹question›

**Recommendation:** ‹option›, because ‹reason 1› and ‹reason 2›. Main risk: ‹risk›, mitigated by ‹action›.
**Decider:** ‹name or role› · **Decide by:** ‹date› · **If no decision:** ‹consequence›

## Context
‹Why this decision, why now, in three to five lines.›

## Options
1. ‹Status quo›
2. ‹Option›
3. ‹Option›

## Criteria
| Criterion | Weight | Definition | Hard constraint? |
|-----------|--------|------------|------------------|
| ‹criterion› | ‹%› | ‹how it is judged› | ‹yes or no› |

## Assessment
| Option | ‹criterion 1› | ‹criterion 2› | Cost | Main risk | Weighted score |
|--------|---------------|---------------|------|-----------|----------------|
| ‹option› | ‹evidence, score› | ‹evidence, score› | ‹amount› | ‹risk› | ‹score› |

## Reversibility
‹Per option: reversible or not, cost and time to undo.›

## The case for the runner-up
‹Its strongest argument, stated fairly.›

## Consulted
- ‹Person or role›: ‹position›

## Next steps and review
- First step: ‹action, owner, date›
- Revisit if: ‹condition›
```
