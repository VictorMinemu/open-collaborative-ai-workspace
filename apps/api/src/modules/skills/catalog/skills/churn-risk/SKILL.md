---
name: churn-risk
description: Assesses an account at risk of leaving from its warning signals, finds the most likely root cause and writes a save plan with owners, dates and an escalation path; use it as soon as a customer shows signs of cancelling or not renewing.
version: 1.0.0
---

# Churn risk

Turns warning signs about one customer into a clear assessment and a save plan: how serious the risk is, why it is
happening, what the team will do and by when, and when to escalate. The account team carries out the plan and makes any
commercial offer; the draft only proposes.

## When to use

- A customer asked about cancelling, terms of exit, data export or a downgrade.
- Usage dropped sharply, the sponsor left, a severe issue is unresolved, or a renewal is near with no engagement.
- A health review turned an account red.
- Not for a routine review of a healthy account: use the customer health review skill. Not for a single angry
  ticket that support can resolve: use the support reply skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The signals seen and when: usage trend, messages from the customer, support history, payment issues.
2. The account facts: value, renewal or notice date, contract terms on cancellation.
3. The people: sponsor, champion, users, and any change among them.
4. What the customer bought for and what they achieved.
5. What the team can offer without approval, and who approves anything more.

## Method

1. List the signals with dates and sort them into leading (usage decline, champion gone quiet, tickets rising) and
   explicit (a cancellation question, a competitor mentioned, a notice given). Explicit signals mean the save window is
   short; say how long it is from the contract dates.
2. Rate the risk: high when there is an explicit signal or two or more severe leading signals within 30 days of a
   notice date; medium for one severe or several mild signals; low otherwise. State the rule used.
3. Find the root cause, not the symptom. Test the usual causes against the evidence and rank them:
   - Value not realised: the goals they bought for were never reached.
   - Fit changed: new strategy, merger, budget cut, different needs.
   - Relationship lost: the sponsor or champion left and nobody replaced them.
   - Product or service failure: bugs, outages, slow support.
   - Price or competition: a cheaper or better-fitting alternative.
   Ask "why" until the cause is something the team could act on. Mark the cause as confirmed only when the customer
   said it; otherwise it is a hypothesis to test in the first conversation.
4. Decide whether the account is savable and worth saving. If the cause is outside the team's control (the customer is
   closing a business line), plan a graceful exit that protects the relationship and references.
5. Write the save plan: three to five actions, each with an owner and a date, matched to the cause. Value gaps get a
   reset of the success plan with a near-term measurable win; relationship gaps get an executive-to-executive meeting
   and a new champion; product failures get a fix plan with dates from the product team; price concerns get a review of
   packaging before any discount. Put the conversation with the customer first.
6. Prepare the first conversation: its goal (confirm the cause), three open questions, and what the team is ready to
   commit to. Commercial concessions stay as options requiring approval.
7. Set the escalation path: who is told now, what triggers involving a director or executive (no reply within a set
   number of days, a notice received, a value above a threshold), and the latest date to act before the notice period.
8. Define how to know it worked: a signal that must change by a date (usage back above a level, renewal confirmed, a
   new champion named).

## Quality checks

- [ ] Each signal has a date and is marked leading or explicit.
- [ ] The risk rating follows a stated rule and the save window is computed from the contract dates.
- [ ] The root cause is ranked, and marked confirmed or hypothesis.
- [ ] Every action has one owner and a date, and the customer conversation comes first.
- [ ] Discounts and concessions appear only as options needing approval, never as promises.
- [ ] Escalation triggers and the latest date to act are explicit.
- [ ] A measurable success signal with a date is defined.

## Output format

```markdown
# Churn risk: ‹account› - ‹date›

**Risk:** ‹high / medium / low› (‹rule›)   **Value:** ‹amount›   **Notice or renewal date:** ‹date›
**Save window:** ‹days left to act›

## Signals
| Date | Signal | Type |
|------|--------|------|
| ‹date› | ‹signal› | ‹leading / explicit› |

## Root cause
1. ‹Most likely cause› - ‹confirmed / hypothesis› - ‹evidence›
2. ‹Next cause›

## Save plan
| # | Action | Owner | Date |
|---|--------|-------|------|
| 1 | ‹Conversation with ‹role› to confirm the cause› | ‹…› | ‹…› |

## First conversation
- **Goal:** ‹…›
- **Questions:** ‹three open questions›
- **We can commit to:** ‹…›   **Needs approval:** ‹…›

## Escalation
- **Informed now:** ‹roles›
- **Escalate to ‹role› if:** ‹trigger›
- **Latest date to act:** ‹date›

## Success signal
‹What must change, by when.›
```
