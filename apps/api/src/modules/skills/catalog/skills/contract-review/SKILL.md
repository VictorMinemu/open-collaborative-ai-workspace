---
name: contract-review
description: Gives a first-pass review of a commercial contract with a key terms summary, risk flags by clause and a list of questions for counsel; use it before negotiating or signing, never as a legal opinion.
version: 1.0.0
---

# Contract review

Reads a commercial contract the way a careful contracts manager does on a first pass: a one-page summary of the key
terms, the clauses that carry risk for your side with a red, amber or green flag, suggested positions, and the
questions to put to counsel. It prepares the legal review; it does not replace it.

## When to use

- When a supplier, customer or partner contract arrives and someone needs to know what it commits the company to.
- Before a negotiation call, to decide which clauses to push back on.
- When comparing a counterparty's paper against the company's own standard terms.
- Not for a short confidentiality agreement alone (use the NDA triage skill), and not for writing a memo on a
  specific legal problem (use the legal risk memo skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The contract text, including schedules and any documents it refers to (order forms, policies, terms online).
2. Which side the company is on (buyer, seller, licensor, licensee, partner) and what the deal is.
3. The contract value and length, roughly.
4. The company's standard positions or playbook, if one exists.
5. Deadlines: when it must be signed, and whether it renews an existing contract.

If there is no playbook, use the default positions in the method and say so. If referenced documents are missing,
list them as unreviewed rather than assuming their content.

## Method

1. Identify the basics: parties (as defined), the type of agreement, effective date, term, renewal, value, and the
   order of precedence if several documents form the contract. Note every document incorporated by reference.
2. Read the whole contract once before flagging. Clauses interact: a liability cap may be undone by a broad
   indemnity, and a short notice period may hide behind an automatic renewal.
3. Review the high-risk clauses in this order and flag each red (unacceptable as written), amber (negotiate) or green
   (acceptable): limitation of liability (is there a cap, what multiple of fees, what is excluded from it),
   indemnities (who covers what, are they capped, mutual or one-way), termination (for convenience, for breach,
   cure periods, what happens to fees and data on exit), renewal (automatic, notice window, price increases),
   payment (terms, late fees, disputes, price changes), intellectual property (who owns deliverables and
   improvements, licence scope), confidentiality and data protection, warranties and remedies, assignment and change
   of control, exclusivity and non-compete, governing law and dispute forum.
4. For each flag, state in plain words what the clause does, why it matters for your side, and a suggested fallback
   position (for example: "cap liability at twelve months of fees, with carve-outs only for confidentiality breach and
   wilful misconduct"). Default positions, absent a playbook: mutual obligations where possible, a cap tied to fees
   paid or payable, no uncapped indemnity except for third-party IP claims, termination for convenience on
   reasonable notice, a renewal notice window of at least sixty days, and a clear exit with return of data.
5. Check for what is missing, which is often riskier than what is present: no liability cap, no termination right,
   no service levels where the service is critical, no data protection terms where personal data is shared.
6. Check consistency: defined terms used the same way, numbers and dates matching across schedules, and no clause
   in an order form silently overriding the main terms.
7. Write questions for counsel for anything that depends on the governing law, could be unenforceable, or has a large
   exposure. Do not state how a clause would be treated by a court.
8. Put the summary on top: the three things the business owner must know before signing.

## Quality checks

- [ ] Every high-risk clause in the list was located, or recorded as absent.
- [ ] Each flag explains the effect in plain words and offers a fallback position.
- [ ] Clause numbers and quoted wording match the contract exactly.
- [ ] Missing protections are listed alongside the problematic ones.
- [ ] Unreviewed referenced documents are listed.
- [ ] Nothing is presented as a legal conclusion; questions for counsel cover enforceability and governing-law issues.
- [ ] The summary fits in three bullet points a non-lawyer understands.

## Output format

```markdown
# Contract review: ‹agreement type› with ‹counterparty role›
Our side: ‹buyer, seller…› · Value: ‹amount› · Term: ‹length, renewal› · Sign by: ‹date›

## Before you sign: the three points
1. ‹point›

## Key terms
| Term | What the contract says | Clause |
|------|------------------------|--------|

## Risk flags
| Clause | Flag | What it does | Why it matters | Suggested position |
|--------|------|--------------|----------------|--------------------|
| ‹number, title› | red / amber / green | ‹plain words› | ‹effect on us› | ‹fallback› |

## Missing protections
- ‹protection›: ‹why it matters›

## Not reviewed
- ‹referenced document›

## Questions for counsel
1. ‹question›
```

End with: "First-pass review prepared for counsel; not legal advice."

## When to involve a professional

Contract law differs by country, and the same clause can be enforceable in one place and void in another. Involve a
qualified lawyer before signing anything with a red flag, an uncapped or large exposure, exclusivity, a change of
ownership of intellectual property, or personal data processing; whenever the other side is in a different country;
when a dispute, a claim or a termination is in view; and whenever a deadline for notice or renewal is close.
