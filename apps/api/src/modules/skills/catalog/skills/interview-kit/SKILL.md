---
name: interview-kit
description: Builds a structured interview kit with the competencies to assess, the stages and who runs each, the same questions for every candidate, what a good answer looks like and a notes grid; use it before interviews start.
version: 1.0.0
---

# Interview kit

Builds the kit every interviewer uses for one role: which competencies are assessed at which stage, the exact
questions, follow-up probes, what weak, solid and strong answers sound like, and a grid for notes. Structured
interviews predict job performance far better than free conversation, and they are fairer because every candidate
gets the same chance.

## When to use

- Once the job description is agreed and before the first interview is booked.
- When interviewers ask different questions and the debrief turns into opinions.
- When a panel needs to divide topics so candidates are not asked the same thing three times.
- Not for writing the role itself (use the job description skill) or for rating after the interview (use the
  candidate scorecard skill, which takes the competencies from this kit unchanged).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The job description, or at least the outcomes and must-have requirements.
2. The stages planned (screen, technical or work sample, team, final) and their length.
3. Who interviews at each stage, by role.
4. Any skill test or work sample already in use.

If stages are unknown, propose four: a 30-minute screen, a 60-minute skills interview, a 45-minute work sample
review and a 45-minute values and collaboration interview. Do not ask for anything about candidates themselves.

## Method

1. Derive four to six competencies from the must-have requirements and outcomes. Each is a behaviour that can be
   observed ("breaks an ambiguous problem into a plan"), not a trait ("smart", "a good fit"). Drop "culture fit";
   use "works in the way the team values" and spell out those ways.
2. Map competencies to stages so each is assessed at least once and at most twice, and every interviewer owns one or
   two. Put the cheapest, most decisive check (often a must-have skill) in the earliest stage.
3. For each competency write two primary questions: one behavioural ("Tell me about a time you...") and one
   situational or practical ("Here is a situation from this job; how would you approach it?"). Base situations on
   real work of the role, with invented details.
4. Add two or three probes per question that dig for evidence: what the candidate did personally, what the result was,
   what they would do differently. Probes are the same for everyone; interviewers may choose which to use.
5. Write anchors for each question: what a weak, solid and strong answer contains, in observable terms. A strong
   answer names a concrete situation, the candidate's own actions, a measurable result and a lesson.
6. If there is a work sample, keep it under two hours of candidate time, close to real work, and scored against the
   same anchors. Never use unpaid work the company would actually ship.
7. Add interviewer rules: read the kit beforehand, ask every primary question in order, take notes on what was said
   (not impressions), leave ten minutes for the candidate's questions, and do not discuss the candidate with other
   interviewers before writing up.
8. List questions that must never be asked: anything about age, family plans, health, religion, origin, marital
   status or other protected characteristics, and off-script small talk that drifts there.

## Quality checks

- [ ] Every competency is observable and traces to a must-have requirement or outcome.
- [ ] Each competency is covered at one or two stages, and each interviewer knows which ones they own.
- [ ] Every candidate gets the same primary questions in the same order.
- [ ] Each question has weak, solid and strong anchors written as observable content.
- [ ] Any work sample takes under two hours and is not real deliverable work.
- [ ] The kit contains no question touching a protected characteristic and includes the do-not-ask list.

## Output format

```markdown
# Interview kit: ‹role›

## Competencies and stages
| Competency | Why it matters | Stage | Interviewer |
|------------|----------------|-------|-------------|
| ‹observable behaviour› | ‹outcome it supports› | ‹stage› | ‹role› |

## Stage: ‹name› (‹minutes›, ‹interviewer›)
### Competency: ‹name›
**Question 1:** ‹behavioural question›
- Probes: ‹probe›; ‹probe›
- Weak: ‹what it sounds like›
- Solid: ‹what it sounds like›
- Strong: ‹what it sounds like›

**Question 2:** ‹situational question›
‹probes and anchors as above›

## Notes grid
| Question | What the candidate said (facts, examples) | Anchor reached |
|----------|-------------------------------------------|----------------|

## Interviewer rules
- ‹rule›

## Never ask
- ‹topic›
```
