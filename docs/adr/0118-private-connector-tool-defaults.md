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
Adding a server to the organization alone gives no assistant a grant.

On 2026-12-24 we extended private defaults to owner-only accounts created by the
owner in Settings. Without a chat receipt, automatic access requires a single
personal assistant created by the owner without a template. With multiple assistants,
the owner can grant tools to a specific one. Another assistant's receipt or an
outdated version never qualifies as a Settings connection.

Older versions of the tool editor excluded messaging from All. If every previously
selectable tool was granted and no custom selection was saved, include the missing
operations as private defaults. Keep partial selections and explicit opt-outs.

Only the API proxy may interpret a provider's messaging operations. Apply the
same source check to manual grants, templates and private defaults.
OpenClaw receives the existing connector list and call functions. Its native
messaging, administration and execution restrictions stay in force.

For a direct request in the owner's private chat, a reviewed member MCP or hosted
connector can act on the owner's account without an extra confirmation. The chat
shows activity. Explicit personal and organization rules, including independent
reviewers, still apply. Resolve the account and check the locked turn again at
invocation. A shared credential, unattended task, unreviewed install, custom API
write or previous outside result retains its review requirements.

Owner discovery returns tool identifiers and structural schemas without provider
prose. Reading provider results still marks the turn as exposed to outside content.
Treat recognized mutations as writes even if a provider calls them read-only.
The current controller of a private task remains limited to the original turn's
tools and connections. Revocations take effect at the next call.

## Consequences

An owner can turn tools off and on without promoting them to persistent grants.
An operation still requires a provider tool and sufficient delegated permissions.
Enabling defaults does not request broader OAuth scopes or restart the cell.
Large listings include the remaining matching names after the detailed rows.
The agent can request a specific schema with the connector id and tool name.
