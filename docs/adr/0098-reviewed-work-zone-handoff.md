# ADR-0098 · Review the destination before starting Work Zone from a conversation

**Status** Proposed

**Date** 2026-12-16

## Context

A reader can ask to start work from a channel, a thread or an AI chat. The people
who can read the source and those who can use the project or host can differ. A
session also has an owner and a device owner. Copying the source membership would
give misleading results for both groups.

## Decision

Only a signed-in person can review a launch. Resolve their source and their
chosen project, device, runtime, model and permission mode on the server.
Reject an archived project, missing runtime, changed device connection or
unsupported setting. Apply the ordinary create, device, project, prompt and
host admission rules. Display any outstanding host consent. A review consumes
no host consent, calls no model and sends no command.

The person names every intended reader by stable ID, including themselves and
the host owner. Project membership alone adds nobody. Evaluate a provisional
owner or people audience through the session resolver in a rolled-back
savepoint. Reconcile the exact effective set, including any administrators
who could read by exception. Reject missing people, unlisted readers, duplicate
IDs and oversized selections. Return the reason and effective permissions for
each reader. A channel or thread supplies a reference only. The task is new
text and the destination has its own audience.

For an AI chat, resolve the original owner's current rights, eligible source
messages and live participants. Show eligible people omitted from the selection
so the owner can correct it. Every selected person must be a source reader,
including the host owner. A source viewer can only view. A collaborator can
view, comment, prompt, steer or manage the queue only where the destination
already permits it. The initiating owner retains independently authorized
responsibilities. A template cannot override a denial. Keep these ceilings for
the lifetime of the handoff. A later grant must never silently expand them.

The user may edit the proposed summary. Validate each edit as bounded plain
text, mark it as untrusted, keep the original author and message references,
and check the entire resulting first input against the existing limit. Distinguish
the task from the quotation. Recheck the source revision after projecting the
destination. Bind the exact reviewed text, attribution, requester, operation,
source revision, destination settings, connection, host generation and consent,
people, rights and administrator set to a canonical fingerprint.

Require explicit confirmation of this exact review. Store private inputs only
through the protected launch review. The review expires after ten minutes or
at the earlier admission deadline. Repeat the live checks on confirmation,
host decision, activation, hydration and final delivery. A changed decision
requires a fresh review. Consume the review once in the transaction that
reserves the session. Erase the private payload when consumed, refused or
expired. Keep only the replay record required for that operation.

## Consequences

An eligible person may have to repeat the review after another person edits a
message, a grant changes or a host reconnects. This avoids carrying old context
into a different audience. Session history and result cards still require
their own live access decisions. A link to a session grants no access, and a
result can return to the source only after a separate review.
