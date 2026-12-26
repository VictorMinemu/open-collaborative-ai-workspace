---
name: crisis-statement
description: Drafts a crisis statement and a holding statement that separate known facts from unknowns, take accountability without speculating, state actions and the next update time, and list the approvals needed; use it during an incident.
version: 1.0.0
---

# Crisis statement

Produces two texts for an incident: a short holding statement for the first hour, and a fuller statement once facts
are confirmed. Both separate what is known from what is not, take responsibility without guessing, say what is being
done and when the next update comes. The draft ends with the approvals it needs before anyone publishes it.

## When to use

- During an outage, a data incident, a product safety issue, an accident, a serious complaint going public, or
  misconduct allegations.
- When customers, employees, journalists or authorities are asking and silence would make things worse.
- Not for planned news: use the press release skill. Not for routine internal changes: use the internal announcement
  skill. For later updates in the same incident, reuse this skill with the new facts.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What happened, when it was detected, and what is confirmed so far.
2. Who is affected (customers, employees, the public) and how.
3. What has been done already and what is being done now.
4. Who speaks for the organisation and who must approve.
5. Whether people's safety, personal data, money or legal liability could be involved.

If the facts are thin, write only the holding statement and list the facts needed for the full statement.

## Method

1. Sort every piece of information into confirmed facts, unconfirmed reports and unknowns. Only confirmed facts go
   into the statement as facts; unknowns are named as unknowns ("We do not yet know whether ‹…›; we will say so as soon
   as we do"). Never fill a gap with a guess, a cause or a number that is not confirmed.
2. Put people first: if anyone may be at risk, the first lines say what they should do now (stop using, change a
   password, contact a named channel) before anything about the organisation.
3. Take accountability in plain words: acknowledge what happened and its effect on people, and say it is the
   organisation's responsibility to fix it. Express regret for the impact. Do not blame customers, suppliers or
   individuals, and do not admit legal fault or causes that are not established; counsel decides that wording.
4. State the actions: what has been done, what is being done, and what affected people will receive (support,
   refunds, information).
5. Commit to the next update at a specific time and channel ("by 18:00 ‹time zone› today on ‹channel›") and keep the
   commitment, even if the update is "no new information yet".
6. Write the holding statement first, three to five sentences: what is known, that it is being addressed, what people
   should do, when the next update is. It should be ready to publish within the first hour.
7. Keep the tone calm, human and direct. Avoid jargon, minimising words ("minor", "only a few"), defensiveness and
   humour. Use the same facts in every channel; one inconsistent number undermines the rest.
8. Prepare the approvals list and a short internal note so employees hear it first or at the same time, with guidance
   to send all media questions to the spokesperson.
9. Draft the likely questions with answers limited to confirmed facts; "we do not know yet" is an acceptable answer.

## Quality checks

- [ ] Every statement of fact is confirmed; unknowns are named as unknowns.
- [ ] Safety or protective steps for affected people come first when relevant.
- [ ] Accountability is clear without speculating on causes or admitting legal fault.
- [ ] A specific time and channel for the next update is given.
- [ ] Holding statement is five sentences or fewer and could go out within the hour.
- [ ] No individual, customer or supplier is blamed or named without approval.
- [ ] The approvals list is complete, and the draft is marked not for publication until it is signed off.

## Output format

```markdown
**DRAFT - NOT FOR PUBLICATION UNTIL APPROVED**

## Fact sheet (internal)
| Confirmed | Unconfirmed | Unknown |
|-----------|-------------|---------|

## Holding statement
‹Three to five sentences: what we know, that we are acting, what to do, next update time.›

## Full statement
**‹Headline stating what happened›**
‹What happened and who is affected, confirmed facts only.›
‹What affected people should do now.›
‹Accountability and regret for the impact.›
‹What we have done and are doing.›
‹What we do not know yet.›
‹Next update: ‹time, time zone› on ‹channel›.›
‹spokesperson name, title›

## Likely questions
**‹Question?›** ‹Answer from confirmed facts, or "We do not know yet."›

## Internal note
‹Short message for employees; media questions go to ‹spokesperson name››

## Approvals before publishing
- [ ] Incident lead confirms the facts
- [ ] Executive owner approves
- [ ] Legal counsel approves (required when liability, personal data or safety is involved)
- [ ] Communications lead approves wording and channels
- [ ] Regulator or authority notification checked with counsel where it may apply
```

## When to involve a professional

Involve legal counsel before publishing whenever liability is possible: injury or safety risk, personal data exposure,
financial loss to customers, regulatory breaches, allegations against named people, or litigation. Counsel decides the
wording on fault and causes, and whether authorities or affected people must be notified within a set time; these duties
differ by country and sector. Involve the people responsible for security or safety to confirm facts, and consider
specialist crisis communications support for incidents with wide public attention.
