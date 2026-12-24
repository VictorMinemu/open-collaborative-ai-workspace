---
phase: 19-model-proposals
plan: 01
subsystem: agent
completed: 2026-12-24
---

# Natural language in personal chats

The private agent can propose a single intent. A short assent opens a human review. Only a later, explicit confirmation can perform the reviewed operation. The same control works for supported direct requests without waiting for a model.

## Acceptance

The local model run covered six requested drafts and three inputs where no action was requested. The parser also rejects quoted, stale, edited, mixed and misattributed outputs. These fixtures establish individual examples, not an accuracy target.

## Boundaries

Model guidance is limited to direct personal turns. A missing or malformed proposal remains ordinary text. No provider is installed by OCW.

See [the combined verification record](../../research/ASSISTED-OPERATIONS-VERIFICATION.md) and [ADR 0120](../../../docs/adr/0120-reviewed-agent-proposals.md).
