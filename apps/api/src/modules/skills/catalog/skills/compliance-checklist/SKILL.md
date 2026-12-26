---
name: compliance-checklist
description: Builds a compliance checklist that maps each obligation to a control, the evidence that proves it, an owner and a frequency, and lists the gaps with a remediation plan; use it to prepare for an audit or to track obligations.
version: 1.0.0
---

# Compliance checklist

Builds the working tracker a compliance officer keeps: every obligation the company has accepted or is subject to,
the control that meets it, the evidence that proves the control works, who owns it, how often it runs, and an honest
list of gaps with a plan to close them.

## When to use

- Before an external audit, a certification, a customer security questionnaire or a regulator visit.
- When a company has signed contracts or adopted a standard and nobody tracks what it promised.
- To run a quarterly or yearly compliance review.
- Not for drafting the policy text itself (use the policy drafting skill), and not for a one-off review of a single
  process's data use (use the data privacy review skill). Operational risks belong in the risk register skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The source of the obligations: a law or regulation by name, a standard or framework, customer contracts, or
   internal policies.
2. The scope: the whole company, a product, a site or a process.
3. Controls already in place and where their evidence lives.
4. The deadline (audit date, renewal) and who owns compliance.

If the person cannot name the sources, start with an obligations discovery list (contracts, standards, regulators,
policies) and mark the checklist as provisional. Never state from memory what a specific law requires; record the
obligation as the source states it and flag it for confirmation.

## Method

1. List obligations one per row, each written as a requirement in plain words with its source and section ("Source
   ‹name›, section ‹n›: access to customer data is reviewed quarterly"). Split compound requirements; each row must be
   testable on its own.
2. Remove duplicates by mapping: when several sources require the same thing (access reviews, backups, training),
   keep one control and cite every source it satisfies.
3. For each obligation, name the control: the policy, process, technical setting or review that meets it. Classify it
   as preventive (stops the problem), detective (finds it) or corrective (fixes it); critical obligations deserve
   more than one type.
4. Define the evidence an auditor would accept: a log, a signed record, a report, a ticket, a configuration export,
   a training completion list. "We do it" is not evidence. Say where it is stored and how long it is kept.
5. Assign one owner per control by role, and a frequency (continuous, monthly, quarterly, yearly, on event). Add the
   next due date.
6. Test the current state: for each row, mark met (control exists and evidence is current), partly met (control
   exists, evidence missing or stale), not met, or not applicable with the reason.
7. Turn every gap into a remediation item with an action, owner, due date and the interim measure until it is closed.
   Prioritise by consequence: legal or contractual exposure first, then audit findings, then good practice.
8. Set the review rhythm: who reviews the whole checklist, how often, and what triggers an extra review (a new law,
   a new contract, an incident, a new country).

## Quality checks

- [ ] Every row has a source and section, a plain-language requirement, a control, evidence, an owner and a frequency.
- [ ] Each obligation is testable on its own; no row combines several requirements.
- [ ] Evidence is something an auditor could inspect, with a storage place.
- [ ] Every not met or partly met row has a remediation item with owner and due date.
- [ ] Not applicable rows give a reason.
- [ ] No obligation is described as a legal requirement without a cited source, and unconfirmed ones are flagged.

## Output format

```markdown
# Compliance checklist: ‹scope›
Owner: ‹role› · Sources: ‹list› · Last review: ‹date› · Next review: ‹date›

## Status summary
Met: ‹n› · Partly met: ‹n› · Not met: ‹n› · Not applicable: ‹n›

## Checklist
| ID | Obligation (plain words) | Source and section | Control | Type | Evidence and location | Owner | Frequency | Next due | Status |
|----|--------------------------|--------------------|---------|------|-----------------------|-------|-----------|----------|--------|
| C-01 | ‹requirement› | ‹source, section› | ‹control› | preventive | ‹evidence, where› | ‹role› | quarterly | ‹date› | met |

## Gaps and remediation
| ID | Gap | Action | Interim measure | Owner | Due | Priority |
|----|-----|--------|-----------------|-------|-----|----------|

## To confirm with counsel
- ‹obligation whose meaning or applicability is uncertain›
```

## When to involve a professional

Which laws apply, and what they require, differs by country, sector and company size. Involve counsel or a
qualified compliance adviser to confirm the list of applicable laws and their interpretation, before telling a
customer, auditor or regulator that the company complies, when a gap creates legal or contractual exposure, when a
regulator makes contact, and whenever a reporting or remediation deadline applies.
