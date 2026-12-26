---
name: retrospective
description: Plans, facilitates and writes up a team retrospective with a format suited to the situation, what worked and what did not, and a few actions with owners and dates.
version: 1.0.0
---

# Retrospective

Produces everything a facilitator needs for a retrospective and its write-up: the format chosen for the situation,
the facilitation plan with timings, the grouped findings on what worked and what did not, and two or three actions
with an owner and a date that the team will check at the next one.

## When to use

- At the end of a sprint, a project phase, a launch or a whole project.
- After something went wrong, when the team needs to learn without blame (for a production incident with a timeline,
  an incident postmortem fits better).
- When retros have become repetitive and produce actions nobody does.
- Not for reporting progress: use the status report skill. Not for an individual's performance: that belongs in a
  one-on-one, never in a team retro.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. What period or piece of work the retro covers, and how the team feels about it (default: mixed).
2. The team size, whether it is remote or in person, and the time available (default: 60 minutes).
3. Notes, data or feedback already collected (metrics, incidents, comments).
4. The actions from the last retro and whether they were done.
5. Whether this is a plan to run the session, a write-up of one already held, or both.

If facts are thin, plan the session to gather them first; do not draft findings the team did not raise.

## Method

1. Choose the format for the situation:
   - Routine sprint or phase: what went well, what did not, what to try (start, stop, continue is a variant).
   - Low energy or the same complaints every time: a different angle such as sailboat (wind, anchors, rocks, island)
     or a team-chosen theme.
   - After a hard period or a failure: a timeline first, then the highs and lows along it, with an explicit
     no-blame agreement.
   - A long project: one retro per phase with the same questions, so patterns show.
2. Plan the timebox for 60 minutes: set the stage and review last actions (10), gather input silently (10), group and
   vote (10), discuss the top two or three themes (20), agree actions (10). Scale it proportionally for other lengths.
3. Set the stage: restate the purpose (improve how the team works, not judge people), the scope and any agreement on
   confidentiality. Review the previous actions first; undone actions are a finding themselves.
4. Gather input individually before discussion (sticky notes or a shared board, written silently) so quieter people
   are heard and the first speaker does not anchor everyone. Ask for facts and examples, not only feelings.
5. Group similar notes into themes, name each theme, and dot-vote (three votes each). Discuss the top themes only;
   ask why at least twice to reach a cause the team can influence.
6. Agree at most three actions. Each is specific, within the team's control, small enough to start within a week,
   has one owner and a date, and states how the team will know it worked. Anything outside the team's control becomes
   an escalation with an owner, not an action.
7. Write up the retro the same day: format used, top themes with one or two representative points each, what worked
   (to keep), what did not, the actions, and the escalations. Keep it anonymous by default.
8. Put the actions where the team plans its work and start the next retro by checking them.

## Quality checks

- [ ] The format matches the situation and the reason for it is stated.
- [ ] Previous actions were reviewed, with their status recorded.
- [ ] Findings come from the team's input, grouped into named themes; nothing is invented.
- [ ] At most three actions, each with one owner, a date and a success signal.
- [ ] Items outside the team's control are escalations with an owner, not actions.
- [ ] The write-up names no one as the cause of a problem.
- [ ] What worked is recorded, not only what went wrong.

## Output format

Planning a session:

```markdown
# Retro plan: ‹team›, ‹period or project›

Format: ‹format› (why: ‹reason›) · Length: ‹minutes› · Setting: ‹remote or in person›

| Time | Step | Prompt or activity |
|------|------|--------------------|
| ‹0-10› | Set the stage, review last actions | ‹prompt› |
| ‹10-20› | Silent input | ‹questions› |
| ‹20-30› | Group and vote | ‹three votes each› |
| ‹30-50› | Discuss top themes | ‹question to ask› |
| ‹50-60› | Agree actions | ‹action rules› |
```

Writing it up:

```markdown
# Retro: ‹team›, ‹period or project›, ‹date›

## Previous actions
| Action | Owner | Status |
|--------|-------|--------|

## What worked (keep)
- ‹theme›: ‹representative point›

## What did not work
- ‹theme› (‹votes›): ‹representative point›, cause: ‹cause›

## Actions
| Action | Owner | Due | How we will know it worked |
|--------|-------|-----|----------------------------|

## Escalations
- ‹Item outside the team's control› → ‹who›, by ‹date›
```
