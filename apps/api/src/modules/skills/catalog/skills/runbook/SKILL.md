---
name: runbook
description: Writes an operational runbook for one alert or task, with symptoms, diagnostic checks, safe steps each with an expected result, rollback and escalation; use it so anyone on call can handle a known problem.
version: 1.0.0
---

# Runbook

Writes the page an on-call engineer or IT administrator opens at the worst moment: how to recognise the problem, what
to check first, which safe steps to take in order and what each should show, how to undo them, and when and whom to
call.

## When to use

- For each alert that pages someone, and for routine operational tasks done rarely enough to be forgotten (certificate
  renewal, restoring a backup, rotating a credential, failing over a database).
- After an incident, to capture what the responders learned (the incident postmortem skill often produces this as an
  action).
- When only one person knows how to fix something.
- Not for a business process with approvals and records: the SOP skill fits that. Not for designing a new system: use
  the technical design skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The alert or task this runbook covers, and the system and environment it applies to.
2. What responders currently do, from notes, chat history or the postmortem.
3. The tools and dashboards available, named in words.
4. The access a responder needs and who grants it.
5. Escalation contacts by role, and the service's response targets.

If commands are not known, leave `‹command›` placeholders with a description of what the command must do; never invent
a command, a host name or a value.

## Method

1. Start with a header a responder reads in ten seconds: what the runbook covers, the impact if ignored, the urgency,
   and the time after which to escalate if nothing works.
2. Describe the symptoms: the alert text, what users report, which dashboard panels look wrong. Include the false
   alarms that look similar and how to tell them apart.
3. List read-only checks first, in the order that rules out the most common causes fastest: recent deploys or changes,
   dependency health, resource limits (disk, memory, connections), error rates, queue depth. Each check states what to
   look at and what a healthy and an unhealthy result look like.
4. Write the fix steps as numbered actions, each one change at a time, each with the expected result and how long to
   wait before judging it. Mark every step that changes state, and add a warning on any step that loses data, drops
   connections or affects other services. Show commands only as `‹command›` placeholders with the intent in words, run
   against a named environment, and prefer the least disruptive option first (scale out before restarting, restart one
   instance before all).
5. Give every state-changing step a rollback: how to undo it and how to confirm the undo worked. If a step cannot be
   undone, say so and require a check or a second person before it.
6. Define escalation precisely: the conditions (time spent, impact growing, a step failing, data at risk), the role to
   contact, the channel, and the information to hand over (what was checked, what was changed, current state).
7. Add the follow-up: how to confirm full recovery, what to record in the incident log, and who to tell.
8. Test the runbook by walking through it with someone who did not write it, ideally in a staging environment, and
   date the last test at the top. A runbook older than its system's last major change is marked for review.

## Quality checks

- [ ] The header states impact, urgency and the escalate-after time.
- [ ] Checks are read-only and each has a healthy and an unhealthy result described.
- [ ] Every fix step has an expected result and a wait time.
- [ ] Every state-changing step has a rollback or a stated reason it cannot be undone.
- [ ] Commands appear only as placeholders with the intent in words; no real hosts, credentials or destructive
  one-liners.
- [ ] Escalation names roles, conditions and the handover information.
- [ ] The runbook shows its owner and the date it was last tested.

## Output format

```markdown
# Runbook: ‹alert or task name›

**System:** ‹service and environment› · **Owner:** ‹team› · **Last tested:** ‹date›
**Impact if ignored:** ‹…› · **Urgency:** ‹page now / business hours› · **Escalate after:** ‹minutes›

## Symptoms
- ‹alert text and what users see›
- Looks similar but is not this: ‹false alarm and how to tell›

## Checks (read-only)
| # | Check | Healthy | Unhealthy, then go to |
|---|-------|---------|-----------------------|
| C1 | ‹what to look at› | ‹result› | ‹step number› |

## Fix steps
1. ‹Action› - run `‹command›` (‹what it does›) on ‹environment›.
   - Expected: ‹result› within ‹minutes›.
   - Changes state: ‹yes/no›. Warning: ‹side effect, if any›
   - Rollback: ‹how to undo, and how to confirm›

## Escalation
- **When:** ‹conditions›
- **Who:** ‹role› via ‹channel›
- **Hand over:** checks done, changes made, current state

## After recovery
- ‹confirm recovery› · ‹record in the incident log› · ‹notify›
```
