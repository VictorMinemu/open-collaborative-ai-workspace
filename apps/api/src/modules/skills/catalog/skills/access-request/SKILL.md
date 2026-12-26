---
name: access-request
description: Drafts or reviews an access request stating who needs what, why, for how long, the least privilege that does the job, the approver and the review date; use it when someone needs access to a system or data.
version: 1.0.0
---

# Access request

Produces an access request an approver can decide on quickly and an auditor can follow later: the person, the exact
system and permission level, the business reason, the duration, why this is the least privilege that works, who
approves, and when the access is reviewed or removed.

## When to use

- When an employee, contractor, service account or agent needs access to an application, a database, a cloud account,
  a shared drive or a customer data set.
- When an IT administrator or a system owner reviews a request that arrived as "please give me admin".
- When temporary elevated access is needed for an incident or a migration.
- Not for setting the access policy itself: the policy drafting skill fits that. Not for onboarding a whole new hire's
  standard set: use the employee onboarding skill and the role's standard access list.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. Who needs access: name or role, team, employment type, and whether it is a person or a service account.
2. The system or data, and the specific action they need to perform there.
3. Why: the task, ticket or project, and what happens if access is not granted.
4. For how long: a fixed end date, the end of a project, or ongoing with periodic review.
5. Who owns the system or data and can approve.

If the duration is unknown, default to 90 days for project access and 24 hours for emergency elevated access. Never
include a password, key or token in the request; credentials are issued through the organisation's secret store.

## Method

1. Translate the need into actions. Write what the person must do ("read order records for one region to answer
   refund tickets"), then map it to the smallest permission that allows it. Requests stated as a role ("admin",
   "owner") are challenged until the action is clear.
2. Apply least privilege on every axis: the narrowest role (read before write, write before admin), the narrowest scope
   (one project, environment, folder or data set rather than all), and the shortest duration. Prefer a non-production
   environment or masked data when the task allows.
3. Classify the sensitivity of what is accessed: personal data, financial data, production systems, security tooling,
   or ordinary internal data. Sensitive classes need the data owner's approval and, often, a second approver.
4. Check separation of duties. The person should not approve their own access, and a combination of rights that lets
   one person both create and approve a payment, or both change and deploy code without review, is flagged.
5. Set the duration and the end mechanism: an automatic expiry where the system supports it, otherwise a named person
   and a calendar date to remove it. Ongoing access gets a review date, typically every quarter for sensitive systems
   and every six months for others.
6. Name the approver by role: the system or data owner, plus the manager for ongoing access. Emergency access may be
   granted first and approved within one working day, with the reason recorded.
7. State the conditions: multi-factor authentication, a managed device, logging of actions, no sharing of accounts, and
   any training or agreement required for the data class.
8. When reviewing a request, answer with grant as asked, grant with a narrower scope (and say what), or decline with
   the reason and an alternative.

## Quality checks

- [ ] The request names a specific action, not only a role.
- [ ] Role, scope and duration are each the narrowest that allows the action, with the reason stated.
- [ ] The data sensitivity class is identified, and sensitive access has the data owner as approver.
- [ ] The requester does not approve their own access, and conflicting rights are flagged.
- [ ] There is an end date or a review date, with who removes or reviews it.
- [ ] No credential, password or key appears anywhere in the request.
- [ ] Conditions such as multi-factor authentication and logging are stated.

## Output format

```markdown
# Access request - ‹system or data›, ‹requester›

| Field | Value |
|-------|-------|
| Requester | ‹name or role›, ‹team›, ‹employee / contractor / service account› |
| System and scope | ‹system›, ‹environment›, ‹project, folder or data set› |
| Permission | ‹role or permission set› |
| Action it enables | ‹what the person will do› |
| Business reason | ‹task, ticket or project; consequence if not granted› |
| Data sensitivity | ‹personal / financial / production / internal› |
| Duration | ‹start› to ‹end date› (‹automatic expiry: yes/no›) |
| Review date | ‹date›, by ‹role› |
| Approver(s) | ‹system or data owner›, ‹manager› |
| Conditions | ‹multi-factor authentication, managed device, logging› |

## Why this is least privilege
‹One or two sentences: why a narrower role, scope or duration would not work.›

## Separation of duties
‹No conflict found, or the conflict and how it is handled.›

## Decision (for the approver)
‹Grant / grant narrower: ‹what› / decline: ‹reason and alternative››
```
