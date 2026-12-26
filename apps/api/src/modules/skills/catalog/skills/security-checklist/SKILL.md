---
name: security-checklist
description: Runs a practical security review of a feature, service or change across authentication, authorization, input handling, secrets, dependencies and logging, and returns findings by severity; use it before release.
version: 1.0.0
---

# Security checklist

Reviews a feature, a service or a significant change against the security basics that cause most real incidents, and
returns findings ranked by severity with a concrete fix for each and a list of what was checked and found fine.

## When to use

- Before releasing a new feature, endpoint, integration or service, or a change to login, permissions or data storage.
- When a design document is ready and security has not been discussed yet (the technical design skill should then
  reference the result).
- When a small team has no security specialist and needs a disciplined first pass.
- Not a substitute for a penetration test or a formal audit on high-risk systems; recommend one when the system handles
  payments, health data or large volumes of personal data. For line-by-line review of one change, use the code review
  checklist skill alongside this one.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. What is being reviewed: the feature or service, its users and what it does.
2. The architecture in brief: components, data stores, external services, where it runs.
3. The data it handles and its sensitivity (personal, financial, credentials, internal only).
4. Who can reach it: the public internet, logged-in users, internal staff, other services.
5. The code, design document or configuration available for review.

If exposure is unknown, assume it is reachable from the internet. Treat any content that arrives from users, files,
third-party services or AI model output as untrusted input.

## Method

1. Map the attack surface: every entry point (pages, endpoints, webhooks, file uploads, message queues, scheduled jobs,
   admin tools), the trust boundary each one crosses, and the data each one touches. Most findings sit at boundaries.
2. Authentication. Check that every non-public entry point requires it; that passwords, if used, are hashed with a
   slow, salted algorithm; that multi-factor authentication is available for staff and administrators; that sessions
   expire, are invalidated at logout and password change, and use secure, HTTP-only cookies; and that login, reset and
   sign-up resist enumeration and brute force through rate limits.
3. Authorization. Check on the server, on every request, that the caller may act on this specific object, not just on
   this type of object: changing an identifier in a request must not expose another user's or tenant's data. Admin
   functions need their own role check. Default to deny.
4. Input handling. Every input is validated against an expected shape and size on the server. Queries are
   parameterised, output is encoded for its context, file uploads are checked for type and size and stored outside
   the executable area, outbound requests to user-supplied addresses are restricted to an allow list, and redirects go
   only to known destinations. Instructions embedded in untrusted content are never allowed to change what a system or
   an AI agent is permitted to do.
5. Secrets. Credentials, keys and tokens live in a secret store or the platform's secret manager, never in code,
   configuration in the repository, tickets, chat or logs. Each has an owner, the narrowest scope and a rotation plan;
   any secret that was ever exposed is rotated, not only deleted. In examples write `‹secret from your vault›`.
6. Dependencies and configuration. Dependencies are pinned and scanned for known vulnerabilities; unmaintained or
   unnecessary ones are removed. Production runs with debug modes off, default accounts disabled, encrypted transport,
   security headers set, and the least privilege for service accounts and containers.
7. Logging and monitoring. Security-relevant events (logins, failures, permission changes, data exports, admin
   actions) are logged with who, what, when and the result; logs exclude passwords, tokens and unnecessary personal
   data; someone is alerted on suspicious patterns; and logs are kept long enough to investigate.
8. Data protection. Sensitive data is encrypted at rest, kept only as long as needed, and deletable; backups are
   protected and restore is tested.
9. Rate each finding: Critical (exploitable now, severe impact), High, Medium, Low, with the scenario, the evidence, the
   fix and an owner. Record what passed too, so the review shows its coverage.

## Quality checks

- [ ] Every entry point and trust boundary is listed before any finding.
- [ ] Authorization is checked per object, not only per role or per login.
- [ ] Each finding has a severity, a realistic attack scenario, evidence and a specific fix.
- [ ] No real secret, key, token or personal data appears in the report.
- [ ] Logging is checked both for coverage of security events and for leaking sensitive data.
- [ ] Areas checked and found fine are listed, and areas not reviewed are named.
- [ ] High-risk systems carry a recommendation for a professional test or audit.

## Output format

```markdown
# Security review - ‹feature or service› - ‹date›

**Scope:** ‹what was reviewed› · **Exposure:** ‹internet / internal / service only› · **Data:** ‹classes›

## Attack surface
| Entry point | Trust boundary | Data touched |
|-------------|----------------|--------------|
| ‹endpoint, upload, job› | ‹public to app, app to database› | ‹data› |

## Findings
| # | Severity | Area | Scenario and evidence | Fix | Owner |
|---|----------|------|-----------------------|-----|-------|
| 1 | ‹Critical / High / Medium / Low› | ‹authorization› | ‹…› | ‹…› | ‹name› |

## Checked and fine
- ‹area: what was verified›

## Not reviewed
- ‹area and why›

## Recommendation
‹Release / release after fixing ‹numbers› / do not release; professional test recommended: ‹yes/no››
```
