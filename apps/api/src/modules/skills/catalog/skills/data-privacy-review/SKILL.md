---
name: data-privacy-review
description: Reviews a process, product feature or vendor for privacy with a personal data inventory, purpose and legal basis, sharing, retention, individuals' rights and the risks to address; use it before launch or before sharing data.
version: 1.0.0
---

# Data privacy review

Works through how a process, feature or vendor uses personal data and produces a review the privacy lead or data
protection officer can sign off or send back: what data, why, on what basis, who receives it, how long it is kept,
how people exercise their rights, and the risks with proposed mitigations.

## When to use

- Before launching a feature, a form, a campaign or an internal process that collects or uses personal data.
- Before onboarding a vendor that will receive or store personal data.
- When a process already exists but nobody has written down what it does with people's data.
- Not for writing the company's public privacy notice or internal policy from scratch (use the policy drafting
  skill), and not for a recurring obligations tracker (use the compliance checklist skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What the process, feature or vendor does, in a few sentences, and who it concerns (customers, employees,
   candidates, children, the public).
2. Which data is collected or used, and where it comes from.
3. Where it is stored and who receives it, including vendors and other countries.
4. How long it is kept now, if known.
5. The privacy laws the company follows, if known.

If laws are unknown, review against generic principles (lawfulness, purpose limitation, minimisation, accuracy,
retention limits, security, accountability) and say that a jurisdiction check is needed. Ask for descriptions of
the data, never for real records or samples about real people.

## Method

1. Build the data inventory: each category of data (contact details, account data, usage data, payment data,
   location, special categories such as health or biometrics), its source, the people it concerns, and the systems
   that hold it. Mark special categories and data about children; they raise the bar everywhere.
2. Map each category to a purpose. One purpose per line; "may be useful later" is not a purpose. Data with no purpose
   is the first thing to remove.
3. Name the legal basis for each purpose in generic terms (consent, contract, legal obligation, legitimate interest,
   vital or public interest) and note that the available bases and their conditions depend on the jurisdiction.
   Flag any reliance on consent where people cannot refuse freely, such as employees.
4. Apply minimisation: for each field, could the purpose be met with less (a year instead of a birth date, a region
   instead of an exact location, a pseudonymous id instead of a name)? Propose the reduction.
5. Map sharing: each recipient (vendor, partner, group company, authority), what it receives, why, whether a data
   processing agreement exists, and whether data leaves the country or region.
6. Set retention: a period per category tied to its purpose, with the trigger (account closed, contract ended) and
   the deletion or anonymisation method. "Forever" or "not defined" is a finding.
7. Check individuals' rights: how a person can learn what is held, correct it, delete it, object, take a copy, and
   withdraw consent; who handles the request and within what time.
8. Assess risks to the people concerned, not only to the company: unexpected use, profiling, exposure in a breach,
   discrimination, loss of control. Rate each by likelihood and severity (low, medium, high) and propose a
   mitigation (encryption, access limits, shorter retention, a clear notice, an opt-out).
9. Decide whether a formal impact assessment is likely required: large-scale special categories, systematic
   monitoring, automated decisions with significant effects, new technology on vulnerable people.

## Quality checks

- [ ] Every data category has a source, a purpose, a basis, a retention period and the systems that hold it.
- [ ] Special categories and children's data are explicitly marked or explicitly absent.
- [ ] Every recipient is listed with what it gets, why, and whether data crosses borders.
- [ ] At least one minimisation option was considered for each category.
- [ ] Each risk is rated by likelihood and severity and has a mitigation and an owner.
- [ ] The review contains no real personal data and states which jurisdictions were not checked.

## Output format

```markdown
# Data privacy review: ‹process, feature or vendor›
Owner: ‹role› · Reviewed: ‹date› · People concerned: ‹groups›

## Summary
‹Three lines: what it does with personal data, the main risk, the recommendation.›

## Data inventory
| Category | Source | Purpose | Basis (generic) | Systems | Retention | Special? |
|----------|--------|---------|-----------------|---------|-----------|----------|

## Sharing
| Recipient | Data | Why | Agreement in place | Leaves the country? |
|-----------|------|-----|--------------------|---------------------|

## Individuals' rights
| Right | How it is handled | Owner | Time limit |
|-------|-------------------|-------|------------|

## Risks and mitigations
| Risk to people | Likelihood | Severity | Mitigation | Owner |
|----------------|------------|----------|------------|-------|

## Minimisation options
- ‹field›: ‹reduction›

## Impact assessment needed? ‹yes / no / ask counsel› - ‹why›
```

## When to involve a professional

Privacy law differs by country and region, and some rules apply because of where the people are, not where the
company is. Involve the data protection officer or a privacy lawyer before relying on a legal basis, when special
categories, children's data, monitoring or automated decisions are involved, when data moves to another country,
when an impact assessment may be required, and immediately after any suspected breach, since notification
deadlines can be very short.
