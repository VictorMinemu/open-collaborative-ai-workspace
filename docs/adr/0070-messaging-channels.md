# ADR-0070 — External direct messaging

## Status

Accepted architecture for Phase 07.34. The 07.34-03 release review binds the worker to the exact package,
source, scripts and archive digests. The worker reports unavailable on a missing or incompatible installation.
Synthetic tests cannot demonstrate live pairing or delivery.

## Date

2026-12-14

## Context

A public contact can ask about an approved purpose, request a person or refuse further messages. A workspace
member can administer a connection without permission to read its conversations. Personal agents can act for a
public purpose only with the owner’s explicit, revocable approval. Delivering an internal agent session to a
contact would expose its history, instructions, tools, personal credentials and the organization’s authority.

The operator elected [Baileys](https://github.com/WhiskeySockets/Baileys) as the sole WhatsApp Web transport.
It is unofficial. Protocol changes can interrupt service, pairing can be invalidated and the provider can restrict
the account. Review [WhatsApp’s terms](https://www.whatsapp.com/legal/terms-of-service) and decide whether
the account can bear that risk before enabling a linked device. Telegram has a distinct
[Bot API](https://core.telegram.org/bots/api) identity, a bot token and one update consumer per bot.

## Decision

Keep both transports opt-in. Put the WhatsApp Web socket in one unprivileged, disposable container per verified
account and lease. Only sandboxd owns Docker. A dedicated secret authorizes the broker and an authenticated,
sequenced channel carries the worker protocol. The internal network reaches only its egress proxy, which accepts
the reviewed hosts. The worker checks the TLS destination and path. Offer QR frames briefly in memory only to
the authorized operator and session. Bind credentials and key updates to tenant, account, generation and revision.
Use the platform secret store and authenticated sealing. Invalidate the lease before stopping, replacing or revoking
a connection. Telegram uses a fixed egress client with webhook inspection and one fenced polling cursor. A token
belongs to one verified bot. A different identity needs a separate account. See the [runbook](../MESSAGING.md).

Only the worker imports `@whiskeysockets/baileys@7.1.0`. Keep lifecycle scripts off throughout the frozen
install and offline production deployment. Check the reachable graph against the reviewed receipt before
installation. Never load a fallback. Keep automatic connections and retries disabled. The controller must
authorize the current lease before a socket starts. Consume only the bounded inline identity bootstrap,
discard historical conversations and refuse external history downloads.

Use a per-worker WebSocket agent and a separate HTTP dispatcher for encrypted application state. The SDK
uses Node's built-in fetch. Undici's [compatibility wrapper](https://github.com/nodejs/undici/blob/v8.11.2/lib/dispatcher/dispatcher1-wrapper.js)
adapts the workspace's dispatcher to that callback interface. Both paths enforce the same reviewed proxy,
and the HTTP path checks the request and rejects redirects before the SDK receives a response.

Keep contacts in a separate private inbox. Key peer identity and alias matches per tenant and verified account.
A provider identity cannot be recycled to escape a refusal. Refuse ambiguous destinations. Use the permission
resolver, account ACL, current assignment and restrictive RLS together. Route a shared thread by pin, owner,
exact choice and default, in that order. Keep the selected destination until an authorized handoff. Lock changes
to assignment and channel state, invalidate older work, and notify only eligible readers. Human replies require
the current assignment and effective read and reply permissions. An external contact is never a workspace user.

Process BAJA before other work, including offline synchronization. Cancel unsent replies, suppress all contact,
and require a later, explicit live ALTA followed by a fresh event. PERSONA halts automation and requests a person.
Unclear order, incomplete recovery, an unverified identity or an unresolved send blocks automated delivery. Use
transactional receipts, an ID-only outbox, a fresh drain and a short one-use permit at the submission boundary.
An accepted submission does not establish delivery. Ambiguous attempts require reconciliation without a resend.

Use a separate external event through the authenticated Agent Channel API. Only the control plane may claim
and consume an operation, construct bounded public context, resolve an eligible model, charge once and submit a
reply. The installed plugin never opens an internal turn for this event. Exclude workspace sessions, private
profiles, shared history, files, skills, tools, approvals, delegated identities and subscriptions. Recheck the
public scope, operator, owner consent, purpose, local hours and current limits before irreversible work. Reserve
the maximum in integer micro-euros for contact and account before generation. Retain conservative liability if
billing is ambiguous. The first eligible automatic answer carries server-composed AI and control instructions.

Require an explicit 1–30 day retention choice before collecting direct text. A shorter duration also shortens
existing deadlines. Reads and sends enforce expiry independently of the worker. Purge expired text and drafts,
and remove revoked credential material. Preserve minimal keyed refusal and alias facts, deduplication, accounting
and non-content audit evidence. Limit all operational surfaces to safe states, counts and opaque references.
Encrypted backups can retain earlier copies through the backup window. Restore offline, reconcile later refusals,
revocations and expiry, then reauthorize. Keep the sealing key separate from the backup.

## Consequences

This adds a self-hosted messaging profile, a dedicated broker secret and an operational dependency on healthy
jobs, time synchronization, the secret store and egress. A provider outage may require a human to verify the
remote account, remove a linked device or rotate a bot token. A crash after the submission boundary can leave
an unknown outcome. The system favors a missed reply over a duplicate, an unapproved charge or an unwanted
contact. Synthetic proofs cover local boundaries. They cannot establish external service availability, provider
terms compliance, account safety, successful real pairing or compatibility with future protocol changes.
