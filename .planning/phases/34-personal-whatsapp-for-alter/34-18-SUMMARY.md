---
phase: 34-personal-whatsapp-for-alter
plan: "18"
subsystem: web
status: complete
tags: [whatsapp, personal, cards, approvals, settings, mobile-first, privacy]
requires:
  - phase: 34-03
    provides: "WhatsAppCardView, the whatsapp card kind"
  - phase: 34-04
    provides: "PERSONAL_WA_COPY, fill, the static band fog"
  - phase: 34-07
    provides: "PersonalSendView, PersonalOrgSettings, the /me/whatsapp and /messaging/personal-settings routes"
  - phase: 34-12
    provides: "the whatsapp card view and POST /api/v1/cards/:messageId/whatsapp { action: decline }"
  - phase: 34-14
    provides: "usePersonalStatus, useLink, useEditDraft, usePersonalSettings, useSavePersonalSettings, LinkFlow, ChatPicker"
provides:
  - "WhatsAppLinkCard({ messageId, view, language, agentId, header }) + WhatsAppLinkCardView, shownCardState, whatsappCardPill, linkRequestOf, startLink, declineWhatsAppCard, cardLanguageOf"
  - "WhatsAppSendView / WhatsAppSendBody, shownSendState, sendPillOf, isClamped, canSend, sendDraft, discardDraft, saveDraftEdit, sendLanguageOf"
  - "WhatsAppSendReview on the approval review page"
  - "PersonalSwitch / PersonalSwitchView, switchIntent, saveOrgSwitch, countLine; SettingsBody in settings.tsx"
  - "contracts: WhatsAppSendCardView (PersonalSendView + draftId) on AgentCard.whatsappSend and on the fields ApprovalView"
affects: [34-16, 34-19, 34-20]
tech-stack:
  added: []
  patterns:
    - "Platform cards whose pill follows a client-derived state render their own frame in OrdinaryAgentCard and receive the kind row as a render prop"
    - "Card language read from the stored summary the API wrote in it"
key-files:
  created:
    - apps/web/components/messaging/personal/link-card.tsx
    - apps/web/components/messaging/personal/link-card.test.tsx
    - apps/web/components/chat/whatsapp-send-view.tsx
    - apps/web/components/chat/whatsapp-send-view.test.tsx
    - apps/web/components/messaging/personal-switch.tsx
    - apps/web/components/messaging/personal-switch.test.tsx
  modified:
    - apps/web/components/chat/agent-card.tsx
    - apps/web/components/chat/agent-card.test.tsx
    - apps/web/components/approvals/approval-review.tsx
    - apps/web/components/agent/approvals/approval-item.tsx
    - apps/web/components/agent/agent-chat-row.tsx
    - apps/web/components/messaging/settings.tsx
    - apps/web/components/messaging/settings.test.tsx
    - apps/web/lib/card-queries.ts
    - packages/contracts/src/approvals.ts
    - packages/contracts/src/agent-cards.ts
    - packages/contracts/src/approvals.test.ts
decisions:
  - "The link card's state is the stored one moved on by the member's live status: declined and off stay; an open card reads off when the switch goes off; a working link reads choosing (chosen scope, nothing chosen), syncing or done; attention reads failed. The pill follows that state, so the card renders its own frame with the kind row passed in."
  - "Card language comes from the stored summary the API writes in it ('Conectar WhatsApp', 'Borrador de WhatsApp para revisar'); English otherwise. WhatsAppCardView has no language field."
  - "The send view travels as WhatsAppSendCardView = PersonalSendView + draftId, on AgentCard.whatsappSend (owner only) and on the fields ApprovalView. The draft id is needed for PATCH /me/whatsapp/drafts/:id, and PersonalSendView has none."
  - "The plate clamps on its own (12 lines or 960 characters), not through UntrustedText's internal Show more, because Send must know when the full text is on screen. A new digest resets 'read' and 'expanded'."
  - "One press approves the shown hash with no second confirm. A 409 reads 'changed' and rereads the card. Any other failure keeps the draft pending with a toast and never retries. Unconfirmed, sent, refused, discarded, expired and blocked render no button at all."
  - "The review page uses its own ReviewFrame title and pill with the same send body, deciding on /approvals/:id/decision."
metrics:
  duration: "about 80 minutes"
  completed: 2026-12-28
actuals:
  tokens: 29000
  tasks: 3
  commits: 5
---

# Phase 34 Plan 18: Link card, send card, labels and admin switch Summary

The member links WhatsApp from Alter's card: the card says what Alter will see and the risk, then follows the link live through choosing chats, syncing and done. Each `whatsapp.send` draft shows its whole text before Send works, and every outcome is shown, with no way to resend one that was not confirmed. Admins get the switch first in Settings → Messaging.

## What was built

- **Link card** (`data-testid="whatsapp-link-card"`, `data-state` for all 8 states):
  - The offer shows the static `band` fog with the orb, the title and lead, the three "Lo que verá Alter" lines, the four-radio `<fieldset>` and the D-06 risk box directly above "Ahora no" / "Conectar mi WhatsApp". "Los que yo elija" is the default, and each hint is tied to its radio.
  - Connect posts `{ scope, suggest?, riskAcknowledged: true }`, then mounts `LinkFlow`.
  - Later states:
    - Closing the flow leaves the card on linking, with "Abrir otra vez".
    - Choosing shows `•••• 123`, then "Elegir chats", which mounts `ChatPicker` with the card's `suggested` refs. When the member asked for suggestions, it shows the waiting line for up to 60 s and then the fallback.
    - Syncing, done (with the receipt, the history-unavailable line and a link to `/agent/<agentId>/whatsapp`), declined, failed (with retry) and off.
  - "Ahora no" posts `{ action: "decline" }` to `/api/v1/cards/:messageId/whatsapp`. The stored header is never shown as a field.
- **Send card** (`data-testid="whatsapp-send-card"`, `data-state` for all 8 states plus `changed`):
  - The "Para" line uses the group or person icon, and the chat name goes through `untrustedNodes`. The plate is pre-wrapped and clamped at 12 lines, with "Ver todo".
  - Tags appear for drafts written after reading WhatsApp and for drafts the member edited.
  - The DOM order is Descartar, Editar, Enviar, so on a phone the stacked footer puts Enviar on top. While the text is clamped, Enviar is disabled and `aria-describedby` points to the read-first hint.
  - Editing shows a labelled `Textarea` (`maxLength` 4096, live counter) and refuses empty text. Saving goes through `useEditDraft` with `expectedDigest`.
  - The same body appears on the card and on the review page.
- **Labels:**
  - `kindMeta("whatsapp.send")` returns WhatsApp with `MessageCircle`.
  - `pendingAction` returns "Review message" (now exported).
  - The review page renders `WhatsAppSendReview` when the view carries `whatsappSend`.
- **Admin switch** (`data-testid="whatsapp-org-switch"`):
  - The section has the heading, the body, the org risk box, the switch (off by default) and the count for 0, 1 or many, which is the switch's description.
  - Turning it on saves at once with `expectedRevision` and shows a toast.
  - Turning it off with linked members opens the confirm with "Dejarlo activado" focused and "Desactivar WhatsApp personal" as the default (not destructive) button. With nobody linked it saves at once.
  - When the worker is unavailable, the switch is disabled and the unavailable line replaces the count.
  - The section is first, only for `messaging.manage` viewers; the accounts list is unchanged.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1: link card | link-card suite failed (module missing); 2 agent-card whatsapp cases failed | 702fc5fef (12 + 3 cases) |
| 2: send card and labels | contracts: 2 cases failed (no `WhatsAppSendCardView`); 3 wiring cases failed (labels, review, card). For the send-view suite itself, I wrote the module before the first run, so no failing run was observed | ed54fba6d |
| 3: admin switch | personal-switch suite failed (module missing); settings order case failed | 25b789151 |
| copy fix | — | 2173c229e |
| security fix (coordinator) | 1 case failed (no warning, Send enabled for an unnamed chat) | 92e99f304 |

## Verification

- The plan's three verify commands pass: link-card + agent-card; whatsapp-send-view, agent-card, approvals-page, agent-chat-row and approvals; personal-switch + settings.
- Combined runs:
  - `apps/web/components/messaging`, whatsapp-send-view and agent-card: 23 files, 331 tests.
  - `packages/contracts/src`: 174 files, 3,048 tests.
- `pnpm --filter @ocw/contracts typecheck` is clean. `pnpm --filter @ocw/web typecheck` is clean for every file in this plan. The only errors left come from 34-17's in-progress RED files (`model.test.ts`, `follow-ups.test.tsx`, `whatsapp-page.test.tsx`).
- `biome check` on the touched files reports no errors. The `useTemplate` infos it prints are pre-existing.
- Not run:
  - `pnpm verify` (focused checks only, per the shared rules).
  - A browser screenshot at 360, 768 and 1440. The web project has no DOM, the send card needs 34-16's server view, and 34-20 owns the e2e screenshots.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - Blocking] The send view had no wire field.** `AgentCard` and `ApprovalView` had nowhere to carry `PersonalSendView`, and that view has no draft id for the edit route. I added `WhatsAppSendCardView` (strict: `PersonalSendView` + `draftId`) in `approvals.ts`, `AgentCard.whatsappSend`, and `whatsappSend` on the fields view, with 2 contract cases. Agents cannot set it, because `AgentCardInput` picks its fields. I left `personal-whatsapp.ts` alone because 34-15 had uncommitted edits in it. Commit ed54fba6d.
2. **[Rule 2 - Missing critical] Live updates dropped the card view.** `whatsapp` was not in `PER_VIEWER_CARD_KINDS`, so a realtime update would swap the owner's card back to the bare frame. I added `whatsapp → "whatsapp"` in `lib/card-queries.ts` and updated the pinned list. Commit 702fc5fef.
3. **[Rule 1 - Bug] Wrong error words.** A failed decline, send or admin save toasted "No se ha podido vincular". Each now says "No se ha podido completar / guardar. Inténtalo de nuevo." in ES and EN. These strings sit locally in their components because `personal-copy.ts` is not in this plan. Commit 2173c229e.
4. **Export:** `pendingAction` in `agent-chat-row.tsx` is now exported so its label can be tested.

## Coordinator security fix (commit 92e99f304)

The send card used to show "WhatsApp" when the draft had no chat name, so the owner could approve a send without
knowing who would receive it.

- `canSend` now takes `recipientKnown` (`view.chatName !== null`) and returns false without it.
- The fallback name is replaced by a `role="alert"` warning, `send.unknownRecipient`, in ES and EN in
  `personal-copy.ts`:
  - "No sé a quién va este mensaje. Ponle nombre a este chat en WhatsApp para poder enviarlo desde Alter."
  - "I can't tell who this goes to. Name this chat in WhatsApp to send it from Alter."
- Send stays disabled and its `aria-describedby` points to the warning. Edit and Discard still work.
- 34-16 enforces the same rule on the server and puts the displayed label into the hash.

The case was written first and failed. After the fix: messaging, approvals, agent-card and send-view gave 34 files and
429 tests passed, and `pnpm --filter @ocw/web typecheck` is clean.

## Hand-offs

- **34-16 (send approval):**
  - Post the send card as a platform card of kind `whatsapp` with the approval link `kind: "whatsapp.send"`. Set its title to the stored summary in the card's language ("Borrador de WhatsApp para revisar" / "WhatsApp draft to review"); the web reads the language from it.
  - Compose `card.whatsappSend` (`WhatsAppSendCardView`, owner only) through the card view registry, and `view: { type: "fields", title: <summary>, fields: [], whatsappSend }` on `GET /approvals/:id`.
  - Answer a decision on a changed digest with 409.
  - Blocked reasons the card words: `chat_not_allowed`, `disconnected`, `send_off`, `org_off`. Aliases `send_disabled` and `not_enabled` are understood too; an unknown reason reads "WhatsApp está desconectado".
  - `PER_VIEWER_CARD_KINDS` keeps only the `whatsapp` field across live updates. If the send card must keep `whatsappSend` too, `keepViewerView` needs a second field for that kind.
- **34-19:** the onboarding step only needs to post the card; the card handles everything from there.
- **34-20 (e2e):**
  - Test ids: `whatsapp-link-card`, `whatsapp-send-card` (with `data-state`) and `whatsapp-org-switch`.
  - The send view uses the `send.*` copy keys, so the button labels read "Descartar borrador", "Editar mensaje" and "Enviar mensaje".

## Known Stubs

None. The send card renders only once 34-16 composes `whatsappSend`. Until then it falls back to the summary frame, by design.

## Threat Flags

None beyond the plan's register:
- T-34-18-01: Send stays disabled while the text is clamped.
- T-34-18-02: no action exists in the unconfirmed state.
- T-34-18-03: a test scans every state in both languages for digit runs, QR elements and JIDs.
- T-34-18-04: `untrustedNodes` renders the chat name and the draft.
- T-34-18-05: turning the switch off confirms first, with the safe button focused.

## Self-Check: PASSED

- FOUND: link-card.tsx, link-card.test.tsx, whatsapp-send-view.tsx, whatsapp-send-view.test.tsx, personal-switch.tsx, personal-switch.test.tsx
- FOUND commits: 702fc5fef, ed54fba6d, 25b789151, 2173c229e, 92e99f304
