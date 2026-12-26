---
name: nda-triage
description: Triages a non-disclosure agreement by type, scope, term and carve-outs, flags the red-flag clauses and decides whether it can be signed as standard or must go to counsel; use it when an NDA arrives before a first meeting.
version: 1.0.0
---

# NDA triage

Sorts an incoming non-disclosure agreement in minutes: is it mutual or one-way, what information it covers, how long
it lasts, whether the usual exceptions are there, which clauses are unusual, and a verdict of "standard: sign",
"standard after small edits" or "escalate to counsel".

## When to use

- When a prospect, supplier, investor or partner sends an NDA before a first conversation or data exchange.
- When the company has a standard NDA and needs to know quickly whether the other side's version is close enough.
- Not for full commercial contracts or agreements that include payment, services or licences: use the contract review
  skill. An NDA buried inside a larger agreement belongs there too.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The NDA text.
2. Why it is being signed: what information will flow, and in which direction.
3. The company's standard NDA or the positions it accepts, if any.
4. Who can sign NDAs in the company without legal review, if there is such a rule.

If there is no standard, use the default positions below and say so.

## Method

1. Classify the type: mutual (both sides disclose) or one-way, and check it matches reality. If only the other side
   will receive information, a one-way NDA protecting the company is fine; if both will share, a one-way NDA in their
   favour is a red flag.
2. Check the definition of confidential information. Acceptable: information marked or identified as confidential,
   or that a reasonable person would understand to be confidential. Watch for definitions that cover everything ever
   said, or that require marking so strictly that oral disclosures are unprotected.
3. Confirm the standard carve-outs are present: information already public, already known to the recipient, received
   lawfully from a third party, independently developed, and disclosure required by law with notice where allowed.
   A missing carve-out, especially independent development, is an amber flag.
4. Check term and survival. Typical: one to three years for the agreement and two to five years of confidentiality
   after it; trade secrets may be protected for as long as they remain secret. Perpetual obligations on all
   information are amber.
5. Look for red-flag clauses that do not belong in a plain NDA: non-solicitation of staff or customers,
   non-compete, exclusivity, assignment of ideas or feedback, a licence to use your information, penalty or fixed
   damages amounts, an obligation to buy or negotiate, broad audit rights, or unusual governing law and forum.
6. Check practical obligations: permitted use limited to the stated purpose, who may receive the information
   (employees and advisers with a need to know), return or destruction on request with a backup exception.
7. Decide. Standard: matches default positions, no red flags. Standard after edits: only amber items with simple
   fixes; propose exact replacement wording in plain language. Escalate: any red flag, a one-way NDA against the
   company where both share, or anything you cannot classify.

## Quality checks

- [ ] The type matches the actual direction of information flow.
- [ ] All five standard carve-outs were checked and each is recorded as present or missing.
- [ ] Term and survival periods are stated in numbers.
- [ ] Every red-flag clause in the list was searched for, and any found is quoted with its clause number.
- [ ] The verdict is one of the three options and follows the decision rule.
- [ ] Suggested edits are concrete and the summary does not claim the NDA is legally valid or enforceable.

## Output format

```markdown
# NDA triage: ‹counterparty role› · ‹purpose›

**Verdict:** ‹standard: sign | standard after small edits | escalate to counsel›
**Why:** ‹one or two lines›

| Check | Finding | Flag |
|-------|---------|------|
| Type | ‹mutual or one-way, in whose favour› | ‹green, amber, red› |
| Definition | ‹summary› | |
| Carve-outs | ‹present / missing› | |
| Term and survival | ‹years› | |
| Use and recipients | ‹summary› | |
| Return or destruction | ‹summary› | |
| Governing law and forum | ‹as stated› | |

## Red flags found
- Clause ‹n›: ‹quote› - ‹why it matters›

## Suggested edits
- Clause ‹n›: ‹proposed change in plain words›

## Questions for counsel
- ‹question›
```

## When to involve a professional

Rules on confidentiality, restrictive covenants and penalty clauses differ by country. Send the NDA to a lawyer when
the verdict is "escalate", when it includes non-solicitation, non-compete or any assignment of rights, when the
information involved includes trade secrets, source code or personal data, when the counterparty is in another
country or insists on its own governing law, and whenever a breach or dispute is suspected.
