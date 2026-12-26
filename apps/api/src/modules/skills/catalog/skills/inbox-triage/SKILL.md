---
name: inbox-triage
description: Sorts an executive's inbox into act, delegate, schedule and archive, drafts short replies for the quick ones and flags anything that needs the executive's own decision; use it at the start or end of the day, or after time away.
version: 1.0.0
---

# Inbox triage

Turns a full inbox into a short list the executive can clear in minutes: what only they can decide, what someone else
should handle, what belongs in the calendar, and what can be filed. Quick replies come as drafts; the executive or the
assistant reviews and sends each one.

## When to use

- A daily pass over an executive's inbox by an assistant or chief of staff.
- Catching up after travel, leave or a long day of meetings.
- Setting up a triage routine with clear rules for what the assistant may handle.
- Not for writing a long or delicate email from scratch: the work email skill fits better. Not for planning the week's
  priorities: use the weekly planning skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The messages: sender, subject, date and the text or a summary (a pasted list or export is fine).
2. The executive's current priorities and key people (board, top customers, direct reports, family matters to protect).
3. The delegation map: which topics go to whom (finance, legal, HR, operations, the assistant).
4. What the assistant may answer without asking (acknowledgements, scheduling, routine information).
5. The house tone for replies and the signature to use.

If the delegation map is unknown, propose one from the messages and mark it as a proposal; never forward anything
confidential on a guess.

## Method

1. Scan everything once before acting, newest first, and group threads so one decision covers the whole conversation.
   Flag anything time-critical today (a deadline, a meeting in the next hours, a waiting customer) at the very top.
2. Sort each item into one of four piles, with a reason of a few words:
   - Act (executive): needs their judgement, signature, relationship or authority, such as approvals, sensitive
     people matters, senior external contacts, commitments of money or reputation.
   - Delegate: someone else owns the topic or can answer as well; name the person and what they need.
   - Schedule: needs a meeting, a call or focused time; propose a slot and a length.
   - Archive: newsletters, notifications, FYIs with no action, threads already resolved. Note anything worth reading
     later in a separate reading list.
3. Within Act, rank by consequence and deadline, and write for each one line on what is being asked and the decision
   needed, with the options when they are clear ("Approve the revised budget: yes, no, or ask for a call").
4. Draft quick replies for anything answerable in under five lines: acknowledgements, confirmations, scheduling
   replies, polite declines. Keep them in the executive's voice and leave facts the assistant cannot confirm as
   placeholders.
5. For delegated items, draft a short handover note: what is needed, by when, and whether the executive wants to be
   copied on the answer.
6. Watch for risk: messages that look like payment change requests, unusual urgency from an unknown sender, requests for
   credentials or gift cards, or attachments from unexpected sources. Flag them as possible fraud and never act on
   them; the executive or the security contact checks through a known channel.
7. Respect confidentiality: personal, legal, HR and board matters stay with the executive unless the delegation map
   says otherwise.
8. End with a short summary: counts per pile, the top three decisions, and anything waiting on other people.

## Quality checks

- [ ] Every message is in exactly one pile, with a reason.
- [ ] Time-critical items for today are at the top.
- [ ] Each Act item states the decision needed and, when clear, the options.
- [ ] Delegated items name a person, what they need and a date.
- [ ] Drafts are short, in the executive's voice, and contain no unconfirmed facts or commitments.
- [ ] Possible fraud and confidential items are flagged and not delegated or answered.
- [ ] Nothing is marked as sent; every draft waits for review.

## Output format

```markdown
# Inbox - ‹date, time›

**Today, time-critical:** ‹item and deadline, or "none"›

## Decide (‹n›)
| # | From | About | Decision needed | Options | By |
|---|------|-------|-----------------|---------|----|

## Delegate (‹n›)
| From | About | To | What they need | By | Copy executive? |
|------|-------|----|----------------|----|-----------------|

## Schedule (‹n›)
| From | About | Proposed slot | Length |
|------|-------|---------------|--------|

## Archive (‹n›)
‹Short list; reading list: ‹items worth reading later››

## Flags
- ‹Possible fraud or confidential item, and why›

## Draft replies (for review)
**To ‹sender›, re ‹subject›:**
‹Reply in under five lines›
```
