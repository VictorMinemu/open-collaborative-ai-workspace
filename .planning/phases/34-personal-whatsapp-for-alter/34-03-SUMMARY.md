---
phase: 34-personal-whatsapp-for-alter
plan: "03"
subsystem: agent-channel contracts and OpenClaw plugin
status: complete
tags: [whatsapp, agent-tools, contracts, openclaw, taint, parity]
requires: []
provides:
  - "BUILTIN_TOOLS.whatsappRead (ocw_whatsapp_read) and whatsappDraft (ocw_whatsapp_draft), WHATSAPP_READ_FLAGS, WHATSAPP_DRAFT_FLAGS, both tool descriptions"
  - "WhatsAppReadRequest/Response, WhatsAppDraftRequest/Response, WhatsAppChatView, WhatsAppMessageView, WhatsAppChatRef, WhatsAppMessageRef, WhatsAppChatName, WhatsAppSenderName"
  - "isWhatsAppAddressLike (one helper for every display name), WHATSAPP_LIMITS, WHATSAPP_REFUSALS, WHATSAPP_SENTENCES, WHATSAPP_READ_ACTIONS, WHATSAPP_DRAFT_ACTIONS"
  - "platform-owned whatsapp card kind, WHATSAPP_CARD_STATES, WhatsAppCardView, AgentCard.whatsapp"
  - "plugin tools in apps/openclaw-channel/src/whatsapp-tools.ts and client methods whatsappRead/whatsappDraft"
affects: ["34-01 (DB card kind check)", "34-12 (routes and offer)", "34-14", "34-18 (card views)"]
tech-stack:
  added: []
  patterns: ["builtin turn-scoped tool with reserved slot", "hand mirror + parity test", "untrusted_content envelope with escaped delimiters"]
key-files:
  created:
    - apps/openclaw-channel/src/whatsapp-tools.ts
    - apps/openclaw-channel/src/whatsapp-tools.test.ts
  modified:
    - packages/contracts/src/bot-capabilities.ts
    - packages/contracts/src/agent-channel.ts
    - packages/contracts/src/agent-cards.ts
    - apps/api/src/modules/bot-capabilities/turn-policy.ts
    - apps/openclaw-channel/src/agent-channel-protocol.ts
    - apps/openclaw-channel/src/api-client.ts
    - apps/openclaw-channel/src/turn-scoped-tools.ts
    - apps/openclaw-channel/src/register-full.ts
    - apps/openclaw-channel/openclaw.plugin.json
    - apps/web/components/chat/agent-card.tsx
decisions:
  - "Refs are bare uuids (row ids), so a JID or number is refused by shape; display names go through isWhatsAppAddressLike (NFKC, format characters stripped, Nd digits mapped to ASCII; refuses a JID suffix or 7+ digits joined by spaces or +().- anywhere)."
  - "The read answer is one shape for every action (chats, messages, more, nextCursor, bytes, untrusted: true); the draft answer is card_posted (messageId) or draft_only (text)."
  - "The plugin mirror is strict and equal to the contracts (no lenient-reading difference); a model-supplied eventId or agentId is refused, never overwritten."
  - "TURN_PLATFORM_RESERVE is 71 and TURN_CATALOG_TOOLS_MAX 57."
metrics:
  duration: "~55 min"
  completed: 2026-12-28
actuals:
  tokens: 31000
  tasks: 2
  commits: 3
---

# Phase 34 Plan 03: Personal WhatsApp agent tools contract and plugin relay Summary

This plan adds two builtin tools. `ocw_whatsapp_read` always taints the turn. `ocw_whatsapp_draft` is side-effecting and never sends. Both have strict schemas that use only uuid refs, so no JID or phone number can pass. A platform-owned `whatsapp` card kind was added. The OpenClaw plugin relays both tools, and a parity test proves its mirror equals the contracts.

## What was built

- **Contracts (`bot-capabilities.ts`)**: the two names in `BUILTIN_TOOLS` and their flags: read `{ untrustedOutput: true, sideEffecting: false }`, draft `{ untrustedOutput: false, sideEffecting: true }`. Each tool has a description constant: the read one says the content comes from outside, the draft one says it never sends. The reserve gains `+ 2`.
- **API (`turn-policy.ts`)**: `PLATFORM_RESERVE_TOOLS` gains the same two names, so the import-time count check still passes. The offer logic stays with plan 12.
- **Contracts (`agent-channel.ts`)**:
  - Read requests per action: `chats` (scope `allowed`/`names`, cursor), `read` (chatRef, limit ≤ 50, before), `search` (1–200 trimmed, optional chatRef) and `new` (limit ≤ 100).
  - Draft requests: `reply` (1–4,096 characters, not blank, optional replyTo), `propose_chats` (1–500 distinct refs) and `offer_link`.
  - Read and draft answers.
  - The nine refusal codes, one sentence each with no digit runs. The `send_disabled` sentence says the draft is shown in chat because sending after approval is off.
  - `WHATSAPP_LIMITS`, exactly as the plan states.
- **Contracts (`agent-cards.ts`)**:
  - `whatsapp` is appended to `AgentCardKind` and to `PLATFORM_OWNED_CARD_KINDS`.
  - The new strict `WhatsAppCardView` holds the 8 states, up to 500 suggested uuid refs, and a history summary of counts. It has no QR, JID or number field.
  - `AgentCard.whatsapp` was added as a view field only, so `AgentCardInput` strips it.
- **Plugin**:
  - `whatsapp-tools.ts` (modelled on `context-read-tool.ts`). The read tool wraps the whole answer as JSON in `<untrusted_content>` with `<` and `>` escaped, and sets `t.tainted` only after an `ok` answer. A refusal returns the API's sentence without tainting. A failure returns a fixed sentence.
  - The draft tool returns `card_posted` or `draft_only` (sentence plus draft text) and never taints.
  - Both tools refuse with `not_in_turn` or `no_turn` when the turn does not offer them.
  - `api-client.ts` has `whatsappRead` and `whatsappDraft`: one attempt each, to `/whatsapp/read` and `/whatsapp/draft`.
  - The hand mirror lives in `agent-channel-protocol.ts`, `whatsapp` is in `AGENT_CARD_KINDS`, and the names are in the turn-scoped list, in registration and in the manifest.

## Commits

| Task | Commit | Message |
| ---- | ------ | ------- |
| 1 | 87c57c7cf | feat(contracts): personal WhatsApp read and draft tools, refusals, limits and the whatsapp card (34-03) |
| security fix (coordinator) | 4b083cbcc | fix(contracts): personal WhatsApp names refuse JIDs and phone runs after normalization (34-03) |
| 2 | e55731981 | feat(openclaw-channel): relay ocw_whatsapp_read and ocw_whatsapp_draft with a parity-proven mirror (34-03) |

TDD: for each task the cases were written first and seen failing (Task 1: 28 failing, the fix: 2, Task 2: 7) before the code was written. Each task was committed once as tests plus code.

## Verification

- `vitest run packages/contracts/src/` (173 files) passes, except for one failure in a file outside this plan (see Deferred). The three Task 1 suites: 211 tests passed.
- `vitest run apps/openclaw-channel/src/`: 92 files, 1,586 tests passed. This includes `whatsapp-tools.test.ts`, `plugin-contract.test.ts`, `context-read-tool.test.ts` and phase 33's `TURN_PERSON_CONTEXT_BYTES` parity (12_288, unchanged).
- API bot-capabilities unit suites: 4 files, 43 tests passed, so the import-time reserve check holds.
- Typecheck passes for `@ocw/contracts`, `@ocw/api` and `@ocw/openclaw-channel`. `@ocw/web` is clean apart from errors in plan 34-04's in-progress `components/messaging/*` files.
- `skills-turn.int.test.ts` was not run, because it needs testcontainers. Only its pinned constants changed (69 to 71, 59 to 57), and the same values are asserted by the unit suites above.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking] Updated pinned reserve counts outside the plan's file list**
- **Found during:** Task 1
- **Issue:** Five suites hard-code reserve 69 or catalog 59, and they break when the reserve grows by 2.
- **Fix:** Changed the values to 71 and 57, with a Phase 34 comment, in `local-folder-tool.test.ts`, `bot-chat-protocol.test.ts` and `mini-app-tools.test.ts`, in `apps/api/.../skills-turn.int.test.ts`, and in the two pins in `plugin-contract.test.ts`.
- **Commits:** 87c57c7cf, e55731981

**2. [Rule 3 - Blocking] The web card-kind map needed the new kind**
- **Found during:** Task 1 (web typecheck)
- **Issue:** `KIND: Record<AgentCardKind, …>` in `apps/web/components/chat/agent-card.tsx` fails to typecheck once a kind is added.
- **Fix:** Added one entry, `whatsapp: { label: "WhatsApp", icon: MessageCircle }`. Plan 18 renders the body.
- **Commit:** 87c57c7cf

**3. [Rule 3 - Blocking] Plugin manifest and pinned tool lists**
- **Found during:** Task 2
- **Issue:** Registering two more tools broke `registerFull registers every manifest tool` and the board `alsoAllow` case. Every tool must be in `openclaw.plugin.json`, and the tool lists in `reconciler.test.ts`, `openclaw-registration.test.ts`, `register-capabilities.test.ts` and `plugin-contract.test.ts` are pinned.
- **Fix:** Inserted both names right after `ocw_context_read` everywhere, matching both the registration order and the `withTurnScopedTools` order.
- **Commit:** e55731981

**4. [Coordinator security fix] Hardened the display-name check**
- **Issue:** The first check (`PHONE_LIKE`) only caught names made up entirely of a number. JIDs, prefixed numbers such as `~+34 …`, bidi-wrapped numbers and non-ASCII digits all got through.
- **Fix:** Added an exported `isWhatsAppAddressLike`:
  - It normalizes first: NFKC, `\p{Cf}` removed, every `\p{Nd}` digit mapped to ASCII.
  - It refuses a JID suffix (`@s.whatsapp.net|lid|g.us|c.us|broadcast`) or 7+ digits joined only by spaces or `+().-`, anywhere in the name.
  - Chat names, chat view names and sender names all use it, in the contracts and in the mirror.
  - Tests cover every bypass case, plus "Nacho", "Equipo 2024" and "Q3 plan" still passing. A parity test checks that both copies of the helper agree.
- **Trade-off:** A name with a run of 7+ digits, such as "28.12.2026", is refused as well.
- **Commit:** 4b083cbcc (contracts); mirror in e55731981

## Hand-offs

- **Plans 09 and 12 (read model and routes):** the schemas reject any display name that `isWhatsAppAddressLike` flags. Before answering, the API must replace such a chat or sender name with a neutral label, or `sender: null` (for example "Contact" or "Chat"). Otherwise the whole answer fails to parse. That substitution belongs to the plan that builds the read model, not this one.
- **Plan 01:** the DB `message_cards` / `agent_cards` kind check must admit `'whatsapp'`, which plan 01 already lists.
- **Plan 12:** decides when the tools are offered and posts or updates the card through `AgentCard.whatsapp` / `WhatsAppCardView`. The plugin never decides access.

## Deferred Issues

- `packages/contracts/src/mini-app-approval.test.ts` › "admits the complete actions inbox…" fails. It follows the `whatsapp.send` approval kind from 34-02 (commit 9bb380793), and that file is not in this plan. It is left for 34-02's owner.

## Threat surface

All five threat-register mitigations are in place: read flags, wrapping and taint; the platform-owned kind; uuid refs plus the hardened name check; the parity test; and the reserve checked in tests and at import time. No new surface beyond the plan.

## Self-Check: PASSED

- FOUND: apps/openclaw-channel/src/whatsapp-tools.ts, apps/openclaw-channel/src/whatsapp-tools.test.ts
- FOUND commits: 87c57c7cf, 4b083cbcc, e55731981
