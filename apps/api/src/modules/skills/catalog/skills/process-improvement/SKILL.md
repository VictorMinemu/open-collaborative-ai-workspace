---
name: process-improvement
description: Improves a business process by mapping the current state, finding waste and bottlenecks, getting to the root cause, designing the future state and defining the measures that prove it worked; use it when a process is slow, costly or error-prone.
version: 1.0.0
---

# Process improvement

Takes one process from "it does not work well" to a tested improvement: a map of how it runs today, the waste and
bottlenecks with numbers, the root cause, a future-state design, an implementation plan, and the measures that show
whether it worked.

## When to use

- When a process is slow, expensive, error-prone or frustrating for customers or staff, and the cause is unclear.
- When the same problem keeps coming back after quick fixes.
- Before automating a process, so the automation does not lock in a bad way of working.
- Not for documenting a process that already works (use the SOP skill), and not for a one-off incident review on
  systems (use the incident postmortem skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The process, its start and end, and who its customer is (internal or external).
2. The problem in numbers if possible: time taken, error rate, cost, complaints, backlog.
3. How it runs today: the steps, roles and systems, or someone who can walk through it.
4. The target: what good would look like, and by when.
5. Constraints: budget, systems that cannot change, rules that must be kept.

If there are no numbers, start by proposing what to measure for two weeks before redesigning anything.

## Method

1. Define the problem as a measurable gap: "Supplier invoices take 18 working days from receipt to payment approval;
   the target is 5." Agree the start and end points of the process so everyone maps the same thing.
2. Map the current state by walking the process with the people who do it, not from the official procedure. Record
   each step, who does it, the system used, the working time and the waiting time between steps, hand-offs, and
   where rework loops back. A swimlane map (one lane per role) shows hand-offs best.
3. Compute flow numbers: total lead time, total working time, and the share of time that adds value for the customer.
   It is common to find that work is being done less than a tenth of the elapsed time; the rest is waiting.
4. Find waste, using the eight classic types named in words: defects and rework, overproduction (doing more than
   needed), waiting, unused skills, transport and hand-offs, excess inventory or backlog, unnecessary motion or
   searching, and over-processing (extra approvals, duplicate data entry). Mark each on the map.
5. Find the bottleneck: the step with the longest queue in front of it or the lowest capacity. Improving any other
   step first does not speed up the whole.
6. Get to the root cause of the main problem. Ask "why" repeatedly (usually about five times) until you reach a cause
   you can act on, and check each answer with data. For a problem with many possible causes, use a cause-and-effect
   (fishbone) diagram in words: group causes under people, methods, machines and systems, materials and inputs,
   measurement, and environment, then test the most likely two or three.
7. Design the future state: remove steps that add no value, combine hand-offs, move checks earlier, standardise
   inputs, set work-in-progress limits at the bottleneck, and only then automate. Map it the same way and estimate
   the new lead time.
8. Pilot the change on a small scope for two to four weeks, with an owner and a fallback. Compare the measures
   against the baseline before rolling out.
9. Lock in the gain: update the SOP, train the people involved, and keep the key measure on a visible chart with an
   owner who reviews it.

## Quality checks

- [ ] The problem is stated as a measured gap with a baseline and a target.
- [ ] The current map was built with the people who do the work and shows working and waiting time.
- [ ] Waste is identified on the map by type, and the bottleneck is named.
- [ ] The root cause is supported by data, not only by opinion.
- [ ] The future state removes or simplifies steps before automating them.
- [ ] There is a pilot with an owner, a fallback and measures compared with the baseline.
- [ ] Each measure has a definition, an owner and a review frequency.

## Output format

```markdown
# Process improvement: ‹process›
Owner: ‹role› · Customer: ‹who› · Baseline: ‹metric› · Target: ‹metric› by ‹date›

## Problem
‹One measurable sentence.›

## Current state
| Step | Role | System | Working time | Waiting time | Waste type |
|------|------|--------|--------------|--------------|------------|
Lead time: ‹n› · Working time: ‹n› · Value-adding share: ‹%› · Bottleneck: ‹step›

## Root cause
- Why 1: ‹…› ‹Why 2 to 5›
- Evidence: ‹data›

## Future state
| Step | Role | System | Expected time | Change made |
|------|------|--------|---------------|-------------|
Expected lead time: ‹n›

## Pilot plan
Scope: ‹…› · Duration: ‹weeks› · Owner: ‹role› · Fallback: ‹…›

## Measures
| Measure | Definition | Baseline | Target | Owner | Reviewed |
|---------|------------|----------|--------|-------|----------|
```
