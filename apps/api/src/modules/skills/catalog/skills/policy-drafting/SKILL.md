---
name: policy-drafting
description: Drafts an internal company policy with its purpose, scope, clear rules, responsibilities, an exceptions process and a review date, written so people can follow it; use it when a new policy is needed or an old one is unclear.
version: 1.0.0
---

# Policy drafting

Drafts an internal policy people can actually follow: why it exists, who and what it covers, the rules stated as
plainly as possible, who is responsible for what, how to ask for an exception, what happens on a breach, and when it
will be reviewed.

## When to use

- When the company needs a new policy (remote work, expenses, acceptable use of tools, information security, travel,
  conflicts of interest, use of AI tools).
- When an existing policy is long, out of date or ignored, and needs rewriting.
- When an audit, a customer questionnaire or an incident shows a rule exists in practice but not in writing.
- Not for step-by-step operating instructions (use the SOP skill) or a tracker of external obligations (use the
  compliance checklist skill). A policy says what must happen; a procedure says how.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The topic and the problem the policy solves: an incident, a growth stage, a customer or regulator requirement.
2. Who it applies to (all staff, contractors, a department, systems) and in which countries the company operates.
3. Rules already in place in practice, and anything leadership has decided.
4. Who owns the policy and who approves it.
5. Related policies or procedures it must align with.

If ownership is unknown, propose the head of the function the policy concerns, and mark it `‹confirm›`.

## Method

1. Write the purpose in two or three sentences: the risk or goal behind the policy. If the purpose cannot be stated,
   the policy is probably not needed.
2. Define the scope precisely: people (employees, contractors, interns, temporary staff), activities, systems, places
   and any explicit exclusions.
3. Write the rules as numbered statements using "must" for requirements, "must not" for prohibitions and "should"
   for recommendations, and nothing else. One rule per number. Prefer a few clear rules over exhaustive lists; aim for
   ten to twenty.
4. Make rules testable: "approve expenses over ‹amount› in advance" instead of "spend responsibly". Where judgement is
   needed, give the criteria and one invented example.
5. Assign responsibilities by role, never by name: the owner (keeps it current), managers (apply it), every person in
   scope (follows it), and any function with a specific duty (IT, finance, HR).
6. Add an exceptions process: who can grant one, how to ask, how it is recorded and when it expires. Policies without
   one get broken quietly instead.
7. State what happens when the policy is not followed in neutral terms, pointing to the existing disciplinary or
   incident process rather than inventing sanctions.
8. Add definitions for any term a reader might misread, the related documents, the effective date, the review date
   (usually twelve months) and a version history.
9. Read it as someone new in the company: can they tell in five minutes what they must and must not do? Cut legal
   phrasing that adds no meaning.

## Quality checks

- [ ] The purpose names the risk or goal in plain words.
- [ ] Scope lists people, activities and systems, and any exclusion.
- [ ] Every rule is numbered, uses only "must", "must not" or "should", and can be checked.
- [ ] Responsibilities are assigned to roles, with a single owner for the policy.
- [ ] An exceptions process names who approves, how it is recorded and when it expires.
- [ ] The document has an effective date, a review date and a version history.
- [ ] No rule conflicts with the related policies listed.

## Output format

```markdown
# ‹Policy name›
Owner: ‹role› · Approved by: ‹role› · Effective: ‹date› · Next review: ‹date› · Version: ‹n›

## 1. Purpose
‹Two or three sentences.›

## 2. Scope
Applies to: ‹people, activities, systems›. Does not apply to: ‹exclusions›.

## 3. Rules
3.1 ‹Role or everyone› must ‹rule›.
3.2 ‹…› must not ‹rule›.

## 4. Responsibilities
| Role | Responsibility |
|------|----------------|

## 5. Exceptions
‹Who approves, how to request, how recorded, expiry.›

## 6. Breaches
‹Reference to the existing process.›

## 7. Definitions
- ‹Term›: ‹meaning›

## 8. Related documents
- ‹policy or procedure›

## Version history
| Version | Date | Change | Approved by |
|---------|------|--------|-------------|
```

## When to involve a professional

Employment, privacy and sector rules differ by country, and a policy can create obligations or limit what the
company may do. Have an employment lawyer or HR specialist review policies that affect working time, monitoring of
staff, discipline, pay or benefits; have counsel or the compliance owner review any policy written to meet a law,
a regulator or a certification; and consult staff representatives where local rules require it before the policy
takes effect.
