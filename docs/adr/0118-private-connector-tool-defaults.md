# ADR-0118 · Private connector tools after sign-in

**Status** Accepted

**Date** 2026-12-23

Extends [ADR-0115](0115-conversational-connectors.md) and clarifies the boundary of
[ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md) for logical tool names.

## Context

After connecting a mailbox in a private chat, the assistant could read it but could
not propose a draft or send. The defaults excluded writes. The cell's messaging
filter also rejected provider operations such as `OUTLOOK_SEND_EMAIL`.

## Decision

Offer all eligible tools from a private connection made through that assistant.
Derive them from live account versions and receipts for the same owner and assistant.
Keep the existing checks for competing credentials, organization policy, audience,
tool limits and manual selections. Apply these defaults to existing matching receipts.
Adding a server to the organization or signing in through Settings alone gives no
assistant a grant.

Only the API proxy may interpret a private provider's messaging operations.
OpenClaw receives the existing connector list and call functions. Its native
messaging, administration and execution restrictions stay in force.

At delivery and invocation, require owner review for operations with side effects
and recognized mutations even when their annotations claim read access. Use the
existing account- and argument-bound approval flow, including independent reviewers.
The current controller of a private task remains limited to the original turn's
tools and connections. Revocations take effect at the next call.

## Consequences

An owner can turn tools off and on without promoting them to persistent grants.
An operation still requires a provider tool and sufficient delegated permissions.
Enabling defaults does not request broader OAuth scopes or restart the cell.
