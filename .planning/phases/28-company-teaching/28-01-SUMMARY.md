---
phase: 28-company-teaching
plan: "01"
status: complete
subsystem: web
completed: 2026-12-24
---

# Teaching a company in conversation

The personal composer recognizes a request for help configuring the company, instructions with simultaneous and dependent work, and a request to start a reviewed definition. It previews the applicable roles, relative deadlines, internal and external paths, and the cancellation policy. Publishers can inspect the last five editions, restore by number and publish to an eligible audience. Manual activation remains explicit. Learning a routine never creates an event subscription.

Owners select the actual people, review what each will receive and may correct a step before confirmation. Status, cancellation, recovery, substitution and retry use the same conversational entry. Two or more runs with the same reference require a selection. The agent can suggest a backup when the same work was reassigned in multiple runs belonging to the requester and the same edition.

## Verification

The [conversation tests](../../../apps/web/components/agent/today/company.test.ts) first failed without the handlers. Six scenarios now pass, including an initial setup question, a natural example, two deployment scopes, a corrected recipient, a duplicate confirmation, an explicit restoration and a recommendation that excludes other editions. Chromium exercised a mobile owner, a desktop recipient and a reloaded completion receipt. The owner no longer receives fallback names when asking while the directory is still loading.

## Limits

This is a bounded Spanish and English grammar after account and organization setup. Infrastructure bootstrap, acceptance of connector grants and leave policy changes remain in their existing flows. A role in a definition is a prompt to select a person. It confers no authority. No private message silently updates policy.
