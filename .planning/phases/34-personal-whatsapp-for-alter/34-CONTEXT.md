# Phase 34: Personal WhatsApp for Alter — Context

**Gathered:** 2026-12-28 (conversation with Víctor; replaces discuss-phase)
**Status:** Ready for planning
**Research:** [AGENT-ONBOARDING-IDEAL.md § 6](../../research/AGENT-ONBOARDING-IDEAL.md) (flow, open-source precedents, risks).

## Goal

A member can link their own WhatsApp (WhatsApp Web, linked device) so their personal agent reads only the chats they
allow, drafts replies, sends nothing without approval, and can open a follow-up chat when a message matches a rule
they agreed. Víctor's example: Nacho asks him for a feature on WhatsApp → Alter opens a new chat with Víctor that
already holds research on how the feature should work and how other products do it. Nothing is specific to one
person: rules are the member's own words.

## Locked decisions

### D-01 What it is (and is not)

- A **new capability**, not ADR-0070. ADR-0070 stays the organization's inbox for external contacts (no history, no
  internal sessions). Personal WhatsApp is the member's own number, linked as a device, for that member's personal
  agent only. New ADR (next free number after Phase 33's), never edit ADR-0070.
- Reuse the 07.34 infrastructure: the pinned, reviewed Baileys worker (`apps/messaging-whatsapp`), one unprivileged
  disposable container per verified account and lease through sandboxd, the egress proxy, the broker secret, sealed
  credentials bound to tenant/account/generation, leases and invalidation. Add a **personal mode** to the worker rather
  than a second transport.
- Organization switch, **off by default**: an admin turns on "personal WhatsApp for agents" (existing messaging
  settings surface; permission decided by the resolver). Per member: opt-in only.

### D-02 Scope chosen by the member

- Modes: **all chats**, **only chosen chats** (default), **none** (linked but nothing read). "Only work chats": the
  agent proposes a list from chat names, the member confirms → stored as chosen chats.
- The allowlist is data the member edits any time (Settings → Connections, and in the onboarding card). Removing a
  chat stops reading it and purges its stored messages.
- History on link: only for allowed chats, at most `N` days (default 14, max 30). Everything else in the history sync
  is discarded in the worker before it reaches the API.
- Retention of stored text: member-chosen 1–30 days (default 14), enforced on read and purged by a job, like ADR-0070.
- Groups are chats like any other (allowed only if chosen).

### D-03 What the agent can do

- Tools for the member's **personal agent only**, in turns of that member (and automation runs they created):
  list allowed chats, read recent messages of an allowed chat, search allowed chats, draft a reply.
- **Never sends on its own.** A draft becomes a send only through a one-use, hash-bound approval card the member
  presses (new approval kind, same pattern as the other cards). Default config is read-only.
- Every read is **outside content**: it taints the turn (no memory writes after it), like connector reads.
- Decided in the API (`agent-channel/…`), audited with ids and counts only, never message text, never phone numbers in
  logs or audit.

### D-04 Follow-ups ("seguimientos")

- Built on existing automations (ADR-0028/0039/0042): a member-confirmed automation that checks new messages in allowed
  chats every 5–15 minutes (within the 288 runs/day cap) and, per matching message, opens one new agent chat through
  the fan-out path (`ocw_conversation_open`, deduplicated by a hashed key) where the agent works (e.g. research through
  `ocw_research_*` as a long task). The rule is the member's own words ("cuando alguien me pida una feature…").
- A cursor per allowed chat so a message is considered once.
- No new realtime trigger type in this phase.

### D-05 Onboarding step

- Phase 33's skill gains step 8: when the organization switch is on, offer WhatsApp after the voices step, explain the
  scope options and the risk in one sentence, post the link card (QR shown only to that member, ephemeral, as in
  ADR-0070), then learn the WhatsApp voice from the member's own sent messages in allowed chats and propose follow-ups.
- When the switch is off, the skill says nothing about WhatsApp (as today).

### D-06 Risks stated to the member (fixed copy)

- Unofficial connection (WhatsApp Web); WhatsApp may restrict the number; reading only is lower risk than sending.
- Messages of other people in allowed chats are processed to help the member; nothing is kept longer than the chosen
  retention; raw messages never reach memory.

## Constraints

- Plan mode territory (AGENTS.md / CLAUDE.md): permissions, audit, tenant isolation and a schema migration → owner-only
  RLS + restrictive policies on every new table, cross-tenant tests on every query path, migration chained after the
  latest on `main`.
- Secrets/credentials only in the secret store and sealed; QR never stored, never logged.
- No listening port, no new egress host beyond the reviewed WhatsApp hosts of ADR-0070.
- Synthetic tests cannot prove live pairing (same as 07.34). The live pairing on Víctor's phone is a human check at
  the end.

## Verification

- `pnpm verify:changed` while iterating; cached `pnpm verify` before the final commit.
- Synthetic worker tests (history filtered to the allowlist, nothing else forwarded), API integration tests on a real
  ephemeral PostgreSQL (RLS, cross-tenant, retention purge, approval-gated send), web tests for the link card and chat
  picker on mobile and desktop.
