---
name: request-for-quote
description: Prepares a request for quote with clear requirements, quantities, commercial terms, evaluation criteria and a timeline, plus a comparison sheet for the replies; use it before asking suppliers to price a defined need.
version: 1.0.0
---

# Request for quote

Prepares a request for quote (RFQ) that lets every supplier price exactly the same thing, and the comparison sheet to
evaluate their replies like for like: requirements, quantities, delivery and commercial terms, how quotes will be
judged, the timeline, and the format the answer must take.

## When to use

- When the need is well defined (a product, a quantity, a standard service) and the main question is price, delivery
  and terms.
- When at least three suppliers should compete, or a policy requires competing quotes above an amount.
- Not when the solution itself is open and suppliers must propose how to solve a problem: a request for proposal is
  the better tool. To score the replies in depth, use the vendor evaluation skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What is being bought: specification, quality standards, and any brand or equivalence rule.
2. Quantities, with any split by delivery, site or period, and whether volumes are firm or estimated.
3. Delivery place, dates and the delivery terms the company uses.
4. Payment terms, contract length and other commercial conditions.
5. The deadline for quotes and the date a decision is needed.

If the specification is vague, list the questions that would make it precise before drafting; a vague RFQ produces
quotes that cannot be compared.

## Method

1. Write the specification so two suppliers cannot read it differently: dimensions, materials, standards, service
   levels, acceptance criteria. Say whether equivalents to a named brand are accepted and how equivalence is shown.
2. Put quantities in a line-item table with a unit of measure for each, and state whether figures are firm, a
   forecast or a maximum. Ask for prices at two or three volume tiers if volumes may change.
3. State the commercial terms the company expects: price validity (for example 90 days), currency, taxes shown
   separately, delivery terms and who bears transport and insurance, payment terms, warranty, penalties for late
   delivery if any, and that the company's standard terms apply unless agreed otherwise.
4. Define what the quote must include: unit and total price per line, all extra charges, lead time from order,
   minimum order quantities, warranty, and any deviation from the specification listed explicitly.
5. Publish the evaluation criteria and their weights in the RFQ (for example price 60, lead time 20, warranty and
   service 20). Telling suppliers how they will be judged improves quotes and keeps the process fair.
6. Set the timeline: issue date, deadline for questions, date answers to questions are shared with all suppliers,
   quote deadline, decision date. Allow at least ten working days for standard items.
7. Prepare the response template and the comparison sheet at the same time, with the same lines, so quotes drop
   straight into it. Normalise each quote to the same quantity, delivery terms and currency before comparing.
8. Add the rules of the process: one contact role for questions, answers shared with all bidders, late quotes not
   considered, no commitment to buy, and confidentiality of the information shared.

## Quality checks

- [ ] Every line item has a specification, a unit of measure and a quantity marked firm, forecast or maximum.
- [ ] Delivery place, date and terms are stated.
- [ ] Evaluation criteria and weights are in the RFQ itself and sum to 100.
- [ ] The timeline includes a question deadline and leaves enough time to quote.
- [ ] The response template asks for all extra charges, lead time, minimums and deviations.
- [ ] The comparison sheet uses the same lines as the template and normalises quantity, currency and delivery terms.

## Output format

```markdown
# Request for quote: ‹reference› · ‹what is being bought›
Issued: ‹date› · Questions by: ‹date› · Quotes due: ‹date and time› · Decision by: ‹date›
Contact for questions: ‹role›, ‹email›

## 1. Background
‹Two lines on the need.›

## 2. Requirements
| Line | Item and specification | Unit | Quantity | Firm / forecast / max | Delivery date and place |
|------|------------------------|------|----------|-----------------------|-------------------------|

## 3. Commercial terms
- Price validity: ‹days› · Currency: ‹currency› · Delivery terms: ‹terms›
- Payment terms: ‹terms› · Warranty: ‹period› · Contract length: ‹period›

## 4. What your quote must include
- ‹item›

## 5. How quotes are evaluated
| Criterion | Weight |
|-----------|--------|
| Price | ‹60› |

## 6. Rules of the process
- ‹rule›
```

Then the comparison sheet:

```markdown
| Line | ‹Supplier A› unit price | ‹Supplier B› unit price | ‹Supplier C› unit price |
|------|-------------------------|-------------------------|-------------------------|
| Extra charges | | | |
| Normalised total | | | |
| Lead time | | | |
| Deviations | | | |
| Weighted score out of 100 | | | |
```
