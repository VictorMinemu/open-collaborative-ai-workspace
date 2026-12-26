---
name: incident-postmortem
description: Writes a blameless incident postmortem with a timeline, impact, root causes and contributing factors, and actions with owners and dates; use it after an outage, a security event or a serious near miss.
version: 1.0.0
---

# Incident postmortem

Turns the record of an incident into a blameless review: what happened and when, who and what was affected, why it
happened at the level of systems and decisions, what went well, and a short list of actions with owners and due dates
that make a repeat less likely or less harmful.

## When to use

- After a production outage, a data problem, a security event, a missed customer commitment or a near miss that could
  have been serious.
- When the incident channel, alerts and notes exist but nobody has pulled them into one story.
- When the same kind of incident keeps happening and the team needs causes, not another fix.
- Not during the incident itself: follow the runbook (the runbook skill writes one). Not for a team's general
  reflection on a project: the retrospective skill fits that.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The incident record: chat log, alert history, notes, the status page text.
2. Start, detection, mitigation and resolution times, with the time zone.
3. The impact: users, requests or orders affected, duration, revenue or data at stake, contractual commitments.
4. The changes, deploys or events around the start.
5. The people who responded, by role, and who will review the document.

If a time is unknown, write `‹time unconfirmed›` rather than estimating. Refer to people by role ("the on-call
engineer") in the narrative.

## Method

1. Fix the facts first. Build the timeline in one time zone, from the earliest trigger to full resolution, using the
   logs and messages as evidence. Each entry: time, what happened or was observed, and the source. Mark the key
   moments: trigger, impact start, detection, escalation, mitigation, resolution.
2. Measure the impact in the users' terms: who was affected, how (errors, slowness, wrong data), for how long, and the
   business consequence. Compute time to detect and time to mitigate; they often point to the most useful actions.
3. Keep it blameless. Describe actions and the information people had at the time ("the deploy proceeded because the
   check showed green"), not judgement ("the engineer ignored the warning"). If a person made an error, ask what made
   that error easy and its effect large.
4. Find the causes with repeated "why" questions on each branch, stopping at things the organisation can change:
   design, tooling, process, alerting, documentation, staffing. Expect several contributing factors rather than one
   root cause; list the trigger separately from the conditions that let it cause harm.
5. Record what went well and where the team got lucky. Luck is a risk: a near-miss factor that limited damage by chance
   deserves an action.
6. Write actions that are specific, owned and dated, each tied to a cause. Prefer actions that remove a class of
   failure (a guard, an automated check, a safer default) over reminders to be careful. Classify each as prevent,
   detect sooner, or mitigate faster. Keep the list short enough to be done: five strong actions beat twenty.
7. Check the draft with the responders for accuracy before it is shared, and remove personal data and secrets from
   quoted logs.
8. Write a summary of at most five lines for leadership and customers' representatives: what happened, the impact, the
   main cause, and the most important action.

## Quality checks

- [ ] The timeline uses one time zone and every entry has a source.
- [ ] Impact is stated in user terms with duration, plus time to detect and time to mitigate.
- [ ] No sentence assigns blame to a named person; people appear by role.
- [ ] The trigger and the contributing factors are separated, and each factor is something the organisation controls.
- [ ] Every action has one owner, a due date, a type (prevent, detect, mitigate) and links to a cause.
- [ ] Quoted logs contain no personal data, credentials or internal secrets.
- [ ] The summary is five lines or fewer.

## Output format

```markdown
# Postmortem: ‹incident title› - ‹date›

**Severity:** ‹level› · **Status:** ‹draft / reviewed› · **Author:** ‹role› · **Time zone:** ‹zone›

## Summary
‹At most five lines: what happened, impact, main cause, key action.›

## Impact
- **Who:** ‹users, customers, internal teams›
- **What:** ‹errors, slowness, wrong data›
- **Duration:** ‹start → end› · **Time to detect:** ‹minutes› · **Time to mitigate:** ‹minutes›
- **Business effect:** ‹orders, revenue, commitments›

## Timeline
| Time | Event | Source |
|------|-------|--------|
| ‹hh:mm› | ‹trigger / observation / action› | ‹alert, log, message› |

## Causes
- **Trigger:** ‹the event that started it›
- **Contributing factors:**
  1. ‹condition that allowed or amplified the impact›

## What went well, and where we were lucky
- ‹…›

## Actions
| Action | Type | Cause addressed | Owner | Due |
|--------|------|-----------------|-------|-----|
| ‹specific change› | ‹prevent / detect / mitigate› | ‹factor #› | ‹name› | ‹date› |
```
