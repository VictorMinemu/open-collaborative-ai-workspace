---
name: vendor-evaluation
description: Evaluates vendors against stated requirements with weighted criteria that sum to 100, evidence-based scores, reference checks, risks and a recommendation; use it when choosing or renewing a supplier.
version: 1.0.0
---

# Vendor evaluation

Compares candidate vendors on the same footing: requirements split into must-haves and scored criteria, weights
that sum to 100, scores backed by evidence, reference checks, the risks of each option, total cost, and a
recommendation a budget holder can sign.

## When to use

- When choosing between two or more suppliers, service providers or software tools.
- When a contract is up for renewal and the incumbent should be compared with the market.
- After quotes or proposals come back from a request for quote.
- Not for writing the request sent to vendors (use the request for quote skill first), and not for reviewing the
  vendor's contract terms (use the contract review skill once a vendor is chosen).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What is being bought and the problem it solves, with volume and duration.
2. The vendors being compared and the proposals, quotes or demos available.
3. Requirements that are non-negotiable (security, certification, capacity, location, delivery time).
4. The budget and who decides.
5. What matters most to the people who will use the product or service.

If weights are not given, propose them from what the person says matters, show them, and ask for confirmation
before scoring.

## Method

1. Split requirements into must-haves (pass or fail) and scored criteria. A vendor that fails a must-have is out,
   whatever its score; record why.
2. Choose five to eight scored criteria, typically: fit to requirements, quality or performance, total cost of
   ownership, delivery and capacity, service and support, financial stability, risk and compliance, and the
   relationship (responsiveness, flexibility). Fewer, well-defined criteria beat long lists.
3. Weight them so the weights sum to exactly 100, and fix the weights before looking at scores so they cannot be
   tuned to favour a vendor. Give cost 20 to 40 unless the purchase is a commodity, where it can be higher.
4. Define a scoring scale with anchors: 0 = does not meet, 1 = partly meets, 3 = meets, 5 = exceeds in a way that
   matters to us. Write what a 3 and a 5 mean for each criterion before scoring.
5. Score each vendor on evidence: proposal text, a demo against your own scenarios, a sample or pilot, a reference.
   Note the evidence next to each score. Marketing claims without proof score as "partly meets" at best.
6. Compare total cost of ownership, not the price line: set-up, licences or unit prices, volume tiers, delivery,
   training, internal effort, switching cost and exit cost over the contract term.
7. Check references: at least two customers of similar size and need per finalist, asking about delivery against
   promises, how problems were handled, and whether they would choose the vendor again.
8. Assess risks per finalist: dependency on a single supplier, financial health, data and security, location and
   logistics, contract lock-in. Give each a mitigation.
9. Compute weighted scores (score times weight, summed, divided by 5 to get a total out of 100). If the top two are
   within five points, treat it as a tie and decide on risk and cost, stating so.

## Quality checks

- [ ] Weights sum to exactly 100 and were fixed before scoring.
- [ ] Must-haves are pass or fail, and any vendor failing one is excluded with the reason.
- [ ] Every score cites its evidence.
- [ ] Cost is compared as total cost of ownership over the same term for every vendor.
- [ ] Finalists have at least two reference checks each, or the gap is stated.
- [ ] Each finalist has its risks and mitigations, and near-ties are called out.

## Output format

```markdown
# Vendor evaluation: ‹what is being bought›
Decision owner: ‹role› · Term: ‹years› · Budget: ‹amount›

## Recommendation
‹Vendor›, because ‹two or three reasons›. Runner-up: ‹vendor›.

## Must-haves
| Requirement | ‹Vendor A› | ‹Vendor B› | ‹Vendor C› |
|-------------|------------|------------|------------|
| ‹requirement› | pass | pass | fail (‹reason›) |

## Weighted scores
| Criterion | Weight | ‹Vendor A› | ‹Vendor B› | Evidence |
|-----------|--------|------------|------------|----------|
| ‹criterion› | ‹w› | ‹0-5› | ‹0-5› | ‹source› |
| **Total out of 100** | **100** | ‹n› | ‹n› | |

## Total cost of ownership over ‹term›
| Cost item | ‹Vendor A› | ‹Vendor B› |
|-----------|------------|------------|

## References
- ‹Vendor›: ‹summary of reference feedback›

## Risks
| Vendor | Risk | Likelihood | Impact | Mitigation |
|--------|------|------------|--------|------------|

## Next steps
- ‹negotiation points, contract review, pilot›
```
