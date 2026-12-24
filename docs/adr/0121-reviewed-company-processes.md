# ADR 0121 — Company processes through personal agents

## Status

Proposed for the agent-first release. Supersedes item 2 of ADR 0120 for unattended preparation. Preserves manual private briefings, the limits on model execution and the human decisions in ADR 0119.

## Date

2026-12-24

## Context

An employee can be offline when a request arrives. A colleague may need evidence before acting. Work across departments can take days, change hands or be cancelled after commitments. A recipient's private context cannot become shared process state merely because an agent received the request.

## Decision

Use the existing Fastify control plane, Zod contracts, Drizzle transactions, PostgreSQL row policies, user streams and transactional background source queue. Retain the existing browser composer. Keep the human as the authority for publication, requests, alternatives, commitments and verification.

### Private preparation

After explicit opt-in, a single recipient, organization and personal agent have a window of at most 30 minutes and three initial requests. The request transaction queues only identifiers. The worker checks current ownership, authorization, timestamp and pending revision under a grant lock. It records a deadline classification. The recipient view renders an unsent suggestion. No model, tools, memory, external send or acceptance is involved. Expiry stops new preparation. Stop removes suggestions. A subsequent decision hides an outdated suggestion without restoring quota. User-initiated model work remains a separate, restricted operation.

### Directory and evidence

Resolve leads using current unit membership and require an explicit choice for ambiguous matches or substitutes. Recheck the membership, role and reviewed draft revision at delivery. A draft has one owner-only slot with an expiry of 24 hours. Clearing its payload preserves the version to reject stale devices. Expiry controls availability. It is not a physical deletion guarantee.

Bind a personal agent and source reference to one participant and case revision. Resolve access on preview, confirmation and subsequent checks. A board observation reports completion state. A feed observation reports receipt of the latest verified event. A changed case or source requires review. Revocation returns no source details and removal retains a tombstone. Neither a feed event nor a board status certifies the business outcome. A requester verifies a submitted result separately.

### Company procedures and execution

A reviewed edition has up to 12 steps in eight ordered stages. Steps in one stage run together. Each step carries a routing label, a shareable instruction, a relative deadline and an internal, external or shared audience. A label grants no role. The requester selects active recipients explicitly for each run. A reference is disclosed to each selected participant together with that participant's instruction. The full plan and any recovery note are owner-only. The catalog is readable in the organization or by direct members of the selected unit. Publication requires the existing management permission for that scope.

A publication appends a version, including when restoring old content. The current catalog supports 100 editions per definition. A launch pins its edition, recipients and initial reference under a unique requester key. Replaying that key must match the original inputs. Later revisions have no effect on a running case. Each release checks the current owner, directory, procedure audience, unit authorization and active recipients. The next stage waits for all previous requests to be human-verified. A removed recipient or lost authority blocks that release. A reviewed retry can continue after access returns. Replacing unfinished work requires a fresh version and cannot transfer an accepted obligation.

Cancellation stops new stages and withdraws pending requests. If work was accepted, submitted or verified, reachable participants receive a notice. Existing obligations and verified history remain. The run enters recovery until its owner records a manual resolution. A cancelled run cannot become a verified success. Every mutation and bilateral update uses the existing audit and transaction path. Audit metadata excludes instructions, names and private resolution text.

## Consequences

- Existing one-step procedures, HR decisions, channel observation, private model chats and recurring routines retain their own approval boundaries. No new infrastructure, mandatory hosted service or general-purpose code execution is needed.
- Each organization supplies its own labels, people and rules. The conversation supports a bounded English and Spanish grammar. It does not infer a shared rule from a private chat or interpret an arbitrary policy as executable code.
- The owner can inspect their own prior reassignments. Repeated reassignments may suggest a backup for review. Recommendations never change permissions or republish a procedure.
- This release targets a pilot. The desk returns the owner's runs and visible definition history in one response. A larger deployment requires pagination, retention policy, measured latency and a reviewed succession policy for departed owners. Recovery receipts attest to manual reconciliation. External rollback requires separate evidence and authority.
- Apply both additive migrations after the coordination migration. Deploy matching API workers and web together. Keep the preparation provider-free until runtime usage can be bounded before invocation. See the [pilot checks](../../.planning/research/COMPANY-OPERATIONS-ACCEPTANCE.md).
