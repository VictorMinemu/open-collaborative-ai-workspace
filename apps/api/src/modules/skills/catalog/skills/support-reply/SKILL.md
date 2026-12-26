---
name: support-reply
description: Drafts a reply to a customer support request that restates the issue, gives the answer or the next step with a time, shows empathy without filler and ends with a closing check; use it for any ticket, chat or email from a customer.
version: 1.0.0
---

# Support reply

Drafts a reply a support agent can send after a quick review: the customer sees their problem was understood, gets the
fix or a clear next step with a time, and knows what to do if it is not solved. The agent checks the facts and sends it;
the draft never promises what the agent cannot confirm.

## When to use

- Answering a ticket, chat or email from a customer about a problem, a question or a complaint.
- Rewriting a reply that is technically right but cold, long or confusing.
- Replying to an upset customer when the agent wants a calm, accountable tone.
- Not for writing a public help article from a common question: use the help article skill. Not for sorting a queue of
  tickets by priority: use the ticket triage skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The customer's message (and the thread, if there is one).
2. What the agent knows: the cause, the fix, a workaround, or that it is still being investigated.
3. What the agent can commit to: a refund, a credit, an escalation, a callback time, and who approves it.
4. The channel (email, chat, social reply) and the house style (formal or casual, signature).
5. The customer's context if relevant: plan, history, previous contacts on the same issue.

If the cause is unknown, the draft says what happens next and when the customer will hear back, not a guess at the
cause.

## Method

1. Identify what the customer actually needs: a fix, an answer, a decision (refund, exception), or to be heard. Many
   messages contain two; answer the one that matters most first.
2. Restate the issue in one sentence using the customer's terms and the specific detail they gave (the order, the
   error, the date). This proves the message was read and lets them correct a misunderstanding early.
3. Acknowledge impact once and specifically ("Being locked out on a payroll day is a real problem"). One sentence is
   enough; skip stock phrases such as "we apologise for any inconvenience" and never apologise three times.
4. Give the answer or the next step:
   - Known fix: numbered steps, one action each, with what the customer should see after each.
   - Workaround: say it is temporary and what the permanent fix depends on.
   - Under investigation: what is being checked, by whom, and the time of the next update, even if the update is "no
     news yet".
   - Not possible: say so plainly, give the reason in one line, and offer the closest alternative.
5. Promise only what the agent confirmed. Refunds, credits, deadlines and escalations appear only when the agent said
   they are approved; otherwise phrase as "I have asked ‹team› to review a refund and will update you by ‹time›".
6. Match the channel: chat replies are short and can be split into two messages; emails can carry steps and a summary;
   public social replies move details to a private channel and never include account information.
7. Close with a check that invites a reply if the fix did not work ("If the export still fails after step 3, reply with
   the error text and I will take it from there"), plus the name of the agent.
8. Reread for tone. Remove blame toward the customer, internal jargon, ticket codes the customer cannot use, and any
   personal data that was not needed.

## Quality checks

- [ ] The first lines restate the specific issue in the customer's terms.
- [ ] Empathy appears once, specifically, with no stock apology phrases.
- [ ] The customer knows exactly what to do next or when they will hear back, with a time.
- [ ] Every commitment (refund, credit, deadline, escalation) was confirmed by the agent.
- [ ] Steps are numbered, one action each, with the expected result.
- [ ] The reply fits the channel's length and privacy rules.
- [ ] The close invites a reply if the problem continues.

## Output format

```markdown
**Subject:** ‹Re: specific issue› (email only)

Hi ‹customer name›,

‹One sentence restating the issue with their detail.› ‹One specific acknowledgement.›

‹Answer, or:›
1. ‹Step› - you should now see ‹result›.
2. ‹Step›

‹Or: what we are checking, who, and when you will hear from us: ‹time and time zone›.›

‹Closing check: what to send back if it still fails.›

‹Agent name›
‹Team›
```

After the draft, list in one line anything the agent must confirm before sending (an approval, a date, a fact).
