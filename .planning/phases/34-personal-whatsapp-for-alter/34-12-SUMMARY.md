---
phase: 34-personal-whatsapp-for-alter
plan: "12"
subsystem: agent-channel and bot-capabilities
status: complete
tags: [whatsapp, personal, agent-tools, taint, audit, cards]
requires:
  - phase: 34-03
    provides: "ocw_whatsapp_read / ocw_whatsapp_draft, their flags, request and response schemas, refusals, WhatsAppCardView"
  - phase: 34-07
    provides: "personalAccess, loadPersonalLink, requestPersonalSync"
  - phase: 34-09
    provides: "personal-read.ts read model and follow-up cursors"
provides:
  - "whatsappOffer (pure offer matrix) and personalFollowUpOf in bot-capabilities/whatsapp-offer.ts"
  - "whatsappOfferFor in turn-policy.ts: the reserve of both tools with WHATSAPP_READ_FLAGS / WHATSAPP_DRAFT_FLAGS"
  - "POST /agent-channel/v1/whatsapp/read (chats, read, search, new) and /whatsapp/draft (reply, propose_chats, offer_link)"
  - "whatsapp-card.ts: postWhatsAppCard, updateWhatsAppCard, openWhatsAppCard, the owner-only card view, POST /api/v1/cards/:messageId/whatsapp { action: decline }"
  - "whatsappTurnState and lockedTurn (exported from personal-whatsapp.ts for plan 16's send branch)"
affects: [34-13, 34-15, 34-16, 34-18]
tech-stack:
  added: []
  patterns:
    - "Offer decided once at turn time and recomputed from the stored turn on every call (same pure function)"
    - "Context-read route shape: user-less turn resolution, then the human's own tenant transaction"
    - "Platform card with a header-only payload; per-viewer state through the card view registry"
key-files:
  created:
    - apps/api/src/modules/bot-capabilities/whatsapp-offer.ts
    - apps/api/src/modules/bot-capabilities/whatsapp-offer.test.ts
    - apps/api/src/modules/bot-capabilities/whatsapp-turn.int.test.ts
    - apps/api/src/modules/agent-channel/personal-whatsapp.ts
    - apps/api/src/modules/agent-channel/personal-whatsapp.int.test.ts
    - apps/api/src/modules/agent-channel/whatsapp-card.ts
  modified:
    - apps/api/src/modules/bot-capabilities/turn-policy.ts
    - apps/api/src/modules/agent-channel/index.ts
    - apps/api/src/modules/messaging/personal-state.ts
    - apps/api/src/lib/jobs.ts
    - apps/api/src/lib/chat-agent-bridge.ts
decisions:
  - "Allowed actions are not stored on the turn's tool flags (TurnToolFlags is a closed contract). Each route recomputes whatsappOffer from the stored turn (origin, chain, conversation, agent) plus the live access and link, and also requires the tool on the stored turn."
  - "The offer is read only when the delivery transaction runs as the turn's human (tenantOf(tx).userId). Direct, run and item deliveries already do. Any other transaction offers nothing (fail closed)."
  - "Link states: syncing, connected and paused count as working (full offer). attention can still be read, but gets no chat names and no propose_chats. setup, pairing, disconnected and no link offer only offer_link, and only in direct turns."
  - "offer_link stays allowed on a working link and the route answers already_linked, so the agent hears the fact from the API."
  - "Every read is claimed with uncapped: true and counted on its own budget: allowed whatsapp_read claims per event must be fewer than 10."
  - "read and search are cut to whole messages inside 32 KiB minus a 2 KiB envelope. new passes the same budget to readNew as maxBytes, so cursors never pass what was returned. A claim that fails after readNew rolls the transaction back."
  - "Card language: the owner's agent_onboarding.locale with this agent (connectLanguage), else English."
  - "Ahora no uses the card's own route, POST /api/v1/cards/:messageId/whatsapp { action: decline }. The generic /cards/:id/decision only serves approval-linked and sign-in platform cards, and chat/card-actions.ts is outside this plan."
metrics:
  duration: "about 75 minutes"
  completed: 2026-12-28
actuals:
  tokens: 19800
  tasks: 3
  commits: 5
---

# Phase 34 Plan 12: Personal WhatsApp tool offer, read and draft routes, and the whatsapp card Summary

The owner's own personal agent can now read the owner's allowed WhatsApp chats and draft in them, and nothing else can. A pure offer matrix decides which tools and actions a turn gets. Two cell routes act on that decision call by call: every read taints the turn, reads are bounded, and the audit holds only ids and counts. Drafting never sends. The platform-owned `whatsapp` card carries the link offer and the work-chat proposal.

## What was built

- **Offer (`whatsapp-offer.ts`):**
  - `whatsappOffer(input)` returns `{ tools, readActions, draftActions, chatNames }`.
  - Direct owner turns: read (`chats` with names, `read`, `search`) and draft (`reply`, `propose_chats`, `offer_link`).
  - With no link, only `offer_link`. While the link needs attention: reads, `reply` and `offer_link`, but no names.
  - Run of the owner's `personal_whatsapp` follow-up: `new`, `read` and `search` only.
  - Item turn of such a run: `read`, `search` and `reply`.
  - Nothing for: a team bot, a shared or channel conversation, a consult hop, an invoked skill, an import review, another member, the switch off or the grain denied.
  - `personalFollowUpOf` requires `source_kind = personal_whatsapp`, created by and run as the human.
- **turnPolicy:** `whatsappOfferFor` sits outside the ADR-0129 block and does not need an untainted start. It checks the structural terms first, so most turns query nothing. It reserves the tools with the plan-03 flags.
- **`POST /whatsapp/read`:**
  - Resolves the human user-less, then locks the live turn in the human's transaction (stopped and done excluded).
  - Requires the tool on the stored turn, then re-decides access (`not_enabled`), the link (`not_linked`) and the action (`not_owner_turn`, including `names` outside direct turns and `new` outside follow-up runs).
  - Enforces `read_limit` after 10 reads.
  - Calls the 34-09 read model. Picker fields are stripped for `WhatsAppChatView`.
  - Claims with untrusted output, so the server taints the turn.
  - On a stale link (last sync more than 2 minutes ago), enqueues `messaging.personal.sync` with reason `read`.
  - Audits `messaging.personal_read` with exactly `turnEventId`, `action`, `chats`, `messages` and `bytes`.
- **`POST /whatsapp/draft`:**
  - Same resolution and lock. The claim uses `WHATSAPP_DRAFT_FLAGS` with `outsideContent: true` when the turn is tainted.
  - `reply` requires an allowed chat (and, if given, a visible quoted message). It answers `draft_only` with the text and the `send_disabled` sentence, and posts no card and no approval.
  - `propose_chats` requires every ref to be one of the owner's chats. It stores them in `messaging_personal.suggested`, then updates the open card to `choosing` or posts one in that state.
  - `offer_link` posts the offer card or returns the open one.
  - Audits `messaging.personal_draft` with the action and counts only.
- **Card (`whatsapp-card.ts`):**
  - Posted only by the API through `postConnectorTurnCard`, which checks that the turn is live and non-private.
  - One open card per conversation, held under an advisory lock.
  - The payload is a single header: owner id, state, language. Status and pill follow 34-UI-SPEC §1.3. The summary is "Connect WhatsApp" / "Conectar WhatsApp".
  - The view is owner-only. Suggested refs appear only in the `choosing` state.
  - The decline route (owner only, `offer` state only, 404/409 otherwise) audits `messaging.personal_card_declined`.
  - `CARD_VIEW_FIELDS.whatsapp` is registered.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1 | pure suite failed to import `./whatsapp-offer`; int suite 2 failed with the reserve disabled | bb70bc76a |
| 2 | 7/7 failed with the route unregistered | d8f4f2c1f |
| security fix | 2 failed (read after done = 200; unknown-turn audit had 6 keys) | e18fda00f |
| 3 | 4 of the 5 draft and card cases failed (the generic-route refusal already held through the contract) | 54876838d |

## Verification

- `whatsapp-offer.test.ts` (19), `whatsapp-turn.int.test.ts` (4) and `mini-apps-turn.int.test.ts` pass, 28 tests in total.
- `personal-whatsapp.int.test.ts`: 14 pass. `context-read.int.test.ts`: 4 pass. `skill-suggestion-card.int.test.ts` and `chat/card-views.test.ts` pass.
- Bot-capabilities unit suites: 91 pass.
- `pnpm --filter @ocw/api typecheck`: clean.
- Biome on every touched file: clean.
- Not run, per the shared rules: `pnpm verify`.

## Deviations from Plan

### Coordinator security fixes (commit e18fda00f)

1. **A finished turn could still be read.** `lockedTurn` now locks only a row with `stopped_at` and `done_at` both null, as context read does. Test: a read after `done` answers 404 and writes no read audit.
2. **The unknown-turn audit could capture the payload.** `turnHuman` and `lockedTurn` spread the whole request into `auditUnknownTurn`, which could put the query text there. Metadata is now `{ eventId, agentId }`. Test: both the user-less and the locked path give audit rows with exactly `agentId`, `eventId`, `reason` and `tool`, and no query text.
   - While doing this, the unknown-turn 404 was moved outside the tenant transaction. Inside it, the rollback dropped the audit row.

### Auto-fixed issues

1. **[Rule 3 - Blocking] The sync reason `read` did not exist.** I added `read` to `PersonalSyncReason` (`personal-state.ts`) and to the `messaging.personal.sync` job schema (`lib/jobs.ts`). The jobs.ts line was committed by 34-10's commit 9408c9bd7, which picked up the shared file. Its content is mine and is in HEAD.
2. **[Rule 3 - Blocking] The card view registry had no `whatsapp` field.** I added `whatsapp: "whatsapp"` to `CARD_VIEW_FIELDS` in `lib/chat-agent-bridge.ts`.
3. **[Interpretation] Actions are recomputed, not stored on tool flags.** `TurnToolFlags` is a closed contract (packages/contracts is outside this plan). The routes call the same pure `whatsappOffer` on the stored turn and the live state instead. This is stricter, because a link that degrades during the turn narrows the offer.
4. **[Interpretation] The decline goes through the card's own route,** not `/cards/:id/decision`, which handles only approval and sign-in platform cards.

## Hand-offs

- **34-16 (send after approval):** the `reply` branch in `draftCall` (`personal-whatsapp.ts`) is where the approval card goes when `allowSend` is on. Today it always answers `draft_only`. `whatsappTurnState` and `lockedTurn` are exported.
- **34-15 (scope save):** saving the choice should clear `messaging_personal.suggested` and move the open card with `updateWhatsAppCard(tx, core, { messageId, state })`. `openWhatsAppCard(tx, conversationId, ownerId)` finds it.
- **34-18 (card UI):** "Ahora no" is `POST /api/v1/cards/:messageId/whatsapp` with `{ "action": "decline" }`, answering `{ state: "declined" }`. The view is `card.whatsapp` (`WhatsAppCardView`), shown to the owner only.
- **34-13:** item turns get `read`/`search`/`reply` only when the item's origin ref is the owner's `personal_whatsapp` automation.

### 34-13 hand-off (answered)

- **The `new` action on follow-up runs** was already part of the offer in my files. A run turn of a `source_kind = 'personal_whatsapp'` automation, created by and run as the owner, gets `ocw_whatsapp_read` with `new`, `read` and `search`. Its `ocw_conversation_open` still comes from the run delivery's fan-out offer.
  - Commit 3bd4a3082 adds a real-database case through `whatsappOfferFor`: the run gets `new`, the item gets `read`/`search` plus `reply`, and another automation, another member's follow-up or a non-owner transaction gets nothing.
  - The route side (`new` once per message through the cursors, refused outside such a run) was already covered in `personal-whatsapp.int.test.ts`.
- **Telling the model to pass the message ref as `externalKey`** does not belong in my files. The turn context has no free-text field for it, and `TurnToolFlags` is closed. It belongs in `WHATSAPP_READ_TOOL_DESCRIPTION` in `packages/contracts/src/bot-capabilities.ts`, for example: "In a follow-up run, call new, then ocw_conversation_open with one item per matching message and its messageRef as externalKey". That description is mirrored in `apps/openclaw-channel/src/agent-channel-protocol.ts`, and its parity is checked in `apps/openclaw-channel/src/plugin-contract.test.ts`, so both must change together.
  - The alternative is the run's body sentence (`runSentence` in `apps/api/src/modules/agent-channel/automation-runs.ts`) for `personal_whatsapp` runs.
  - I recommend the tool description, because it travels with the tool on exactly the turns that are offered `new`.

## Known Stubs

None. `reply` returning `draft_only` is the planned default (sending after approval is off); plan 16 adds the other branch.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: endpoint | apps/api/src/modules/agent-channel/whatsapp-card.ts | New user route `POST /api/v1/cards/:messageId/whatsapp`. It is owner-only (unreadable or not the owner = 404), allows only `offer` → `declined`, is rate-limited to 30 per minute and audits ids only. |

T-34-12-01 to 07 are mitigated and tested: the offer matrix and its integration cases, server taint, the audit key set, the generic route refusing the kind, read and size limits, cursors inside the read transaction, and the cross-org and other-member cases.

## Self-Check: PASSED

- FOUND: whatsapp-offer.ts, whatsapp-offer.test.ts, whatsapp-turn.int.test.ts, personal-whatsapp.ts, personal-whatsapp.int.test.ts, whatsapp-card.ts
- FOUND commits: bb70bc76a, d8f4f2c1f, e18fda00f, 54876838d, 3bd4a3082
