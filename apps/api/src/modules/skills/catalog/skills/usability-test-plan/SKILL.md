---
name: usability-test-plan
description: Plans a usability test with its goals, five to eight participants per segment, realistic tasks, a moderator script, success and time metrics and a note-taking grid; use it before testing a prototype or a live product with real users.
version: 1.0.0
---

# Usability test plan

Plans a test with real users that the team can run next week: what it must find out, who takes part, the tasks they
attempt, what the moderator says, how success is measured and how observers take notes.

## When to use

- Before building a design, to check a prototype; after launch, to find why a flow underperforms.
- When the UX review skill raised findings that need confirmation with users.
- Not for surveys or interviews about needs in general: those are discovery research. After the sessions, the research
  synthesis skill turns notes into themes and insights.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. What is being tested (prototype, staging or live product) and the decisions the results should inform.
2. Who the users are, and whether there are distinct segments (new and experienced, buyers and admins).
3. Moderated or unmoderated, remote or in person, and the time available per session.
4. How participants will be recruited and thanked (an incentive, if any).
5. Who will observe and take notes.

If the format is not decided, default to moderated remote sessions of 45 to 60 minutes.

## Method

1. Write three to five research questions tied to decisions ("Can new users set up a project without help?", "Do
   people understand the difference between the two plans?"). Every task and question in the script must serve one of
   them.
2. Recruit five to eight participants per segment. Five sessions usually reveal most of the serious problems in one
   flow for one segment; more participants per segment add confidence, more segments add coverage. Write a short
   screener that selects for behaviour (does the task today, at least monthly) rather than demographics, and excludes
   employees and people in the industry's research panels too often.
3. Write tasks as realistic scenarios with a goal and no hints. Not "Click Settings and add a user", but "A new
   colleague starts Monday. Make sure they can see the team's projects." Avoid words that appear on the button the user
   should find. Order from easy to hard; plan five to eight tasks for an hour, with a clear end point for each.
4. Write the moderator script: welcome and consent (recording, how notes are used, they may stop at any time), the
   reminder that the product is being tested and not them, a request to think aloud, short warm-up questions, the tasks
   with follow-up prompts that stay neutral ("What are you looking for?", "What do you expect to happen?"), and closing
   questions. Prepare what to do when a participant is stuck: wait, then a neutral prompt, then move on and mark it.
5. Define metrics per task: success (completed, completed with help, failed), time on task, errors, and a post-task
   ease rating on a 1 to 7 scale. At the end, an overall ease or confidence question. With few participants, report
   counts ("4 of 6 completed"), not percentages.
6. Prepare the note-taking grid: one row per participant and task, columns for outcome, time, errors, quotes and
   observations, with a tag for severity. Brief observers to write what they saw and heard, not interpretations, and
   never to talk during the session.
7. Pilot the plan with one colleague or friendly user to check timing, task clarity and the prototype's links. Fix the
   script and freeze it before real sessions so results are comparable.
8. Plan logistics: schedule with gaps between sessions, the test environment and test accounts ready, consent records
   stored as the company requires, and a debrief right after each session.

## Quality checks

- [ ] Each task maps to a research question, and every research question has at least one task.
- [ ] Tasks are scenarios with a goal and an end point, without naming the interface element to use.
- [ ] Participant numbers are five to eight per segment, with a behaviour-based screener.
- [ ] The script includes consent, the think-aloud request and neutral prompts for when someone is stuck.
- [ ] Success, time and ease are defined for every task, and results will be reported as counts.
- [ ] A pilot session is scheduled before the first real one.
- [ ] Notes and recordings are handled as the company's consent and retention rules require.

## Output format

```markdown
# Usability test plan - ‹product or flow› - ‹dates›

## Research questions
1. ‹question› - informs: ‹decision›

## Participants
| Segment | Number | Screener criteria | Incentive |
|---------|--------|-------------------|-----------|
| ‹segment› | ‹5-8› | ‹behaviour› | ‹placeholder or none› |

## Format
‹Moderated or unmoderated, remote or in person, ‹n› minutes, tested on ‹prototype, staging, live›.›

## Tasks
| # | Scenario | Research question | Success means | Time limit |
|---|----------|-------------------|---------------|------------|
| 1 | ‹scenario› | ‹#› | ‹end state› | ‹minutes› |

## Moderator script
1. Welcome and consent: ‹text›
2. Warm-up: ‹questions›
3. Tasks: read each scenario, then ‹neutral prompts›
4. Closing: ‹questions›

## Note-taking grid
| Participant | Task | Outcome | Time | Errors | Quote | Observation | Severity |
|-------------|------|---------|------|--------|-------|-------------|----------|
| P1 | 1 | ‹done/help/failed› | ‹mm:ss› | ‹n› | ‹words› | ‹what happened› | ‹tag› |

## Logistics
- Pilot: ‹date› - Sessions: ‹dates› - Observers: ‹roles› - Debrief: ‹when›
```
