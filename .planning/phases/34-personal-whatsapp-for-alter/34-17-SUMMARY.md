---
phase: 34-personal-whatsapp-for-alter
plan: "17"
subsystem: web
status: complete
tags: [whatsapp, personal, agent-section, connections, follow-ups, mobile-first]
requires:
  - phase: 34-04
    provides: PERSONAL_WA_COPY + fill (page., followUps., card., risk. keys)
  - phase: 34-13
    provides: Automation.source = personal_whatsapp, followUpEveryMinutes
  - phase: 34-14
    provides: usePersonalStatus, useLink, useSaveScope, useSaveSettings, useDisconnect, readAllChats, LinkFlow, ChatPicker, relativeTime, issueView/pairIssue
provides:
  - "WhatsAppPage({ agent, backHref }) at /agent/<botId>/whatsapp, plus the pure WhatsAppPageView, pageState, pagePill, attentionKey, lastThree, scopeChoice, scopePurge, scopeRequest, historyPlan, DAY_OPTIONS, WhatsAppConfirmBody"
  - "WhatsAppFollowUps({ agent, language, disconnected, disabled?, hideEmpty?, className? }), WhatsAppFollowUpsView, followUpRules, followUpMeta, followUpMenu, openAgentWithText"
  - "model.ts: route kind whatsapp, whatsappPath(botId), whatsappEntryVisible(status)"
  - "fixed-entries: the agent-entry-whatsapp entry after Follow-ups"
  - "connections-page: WhatsAppConnectionsRow + the row at the top of Connections"
  - "lib/composer-prefill.ts: leavePrefill / takePrefill / useComposerPrefill / withPrefill, consumed by Composer"
affects: [34-18, 34-20, 34-21]
tech-stack:
  added: []
  patterns:
    - "Page split into a pure view (static-markup tested) and a stateful wrapper that owns hooks, dialogs, LinkFlow and ChatPicker"
    - "A composer prefill is one in-memory, viewer- and conversation-bound hand-over that never sends"
key-files:
  created:
    - apps/web/components/messaging/personal/whatsapp-page.tsx
    - apps/web/components/messaging/personal/whatsapp-page.test.tsx
    - apps/web/components/messaging/personal/follow-ups.tsx
    - apps/web/components/messaging/personal/follow-ups.test.tsx
    - apps/web/components/agent/whatsapp-entry.test.tsx
    - apps/web/components/connectors/whatsapp-row.test.tsx
    - apps/web/lib/composer-prefill.ts
  modified:
    - apps/web/components/agent/model.ts
    - apps/web/components/agent/model.test.ts
    - apps/web/components/agent/agent-section.tsx
    - apps/web/components/agent/agent-page-pane.tsx
    - apps/web/components/agent/fixed-entries.tsx
    - apps/web/components/connectors/connections-page.tsx
    - apps/web/components/chat/composer.tsx
decisions:
  - "A link in setup (never paired) or disconnected reads as not linked: the page offers Connect, the entry and the Connections row do not count it as a link left behind."
  - "Narrowing the scope confirms by rank (all > chosen = work > none): all to chosen or work asks 'Remove the chats you didn't choose?', anything to none asks 'Stop reading all your chats?'; widening and chosen/work switches save at once."
  - "A chosen-scope save sends the chats the server lists as allowed (filter=chosen, allowed=true) with the settings revision; all and none send no chats."
  - "Connect posts /me/whatsapp/link with the page's scope choice and riskAcknowledged (the button is the acknowledgement, W1), then mounts LinkFlow; after a 'chosen' link the ChatPicker opens."
  - "Follow-ups: Pause while active, Resume while paused, Delete always; while WhatsApp is disconnected every row reads the disconnected pause and Resume shows disabled."
  - "'Create with Alter' and 'Ask Alter to suggest work chats' open the agent DM with the text in the composer (caret at the end) through a new in-memory hand-over; nothing is sent. Without a DM yet they open New chat with no text."
metrics:
  duration: "about 25 minutes"
  completed: 2026-12-28
actuals:
  tokens: 22100
  tasks: 2
  commits: 4
---

# Phase 34 Plan 17: The WhatsApp page, the follow-ups list and its entry points Summary

The member now manages their own WhatsApp on one page, `/agent/<botId>/whatsapp`. The page shows the status, what Alter reads, history and retention, sending after approval (off by default), follow-ups and Disconnect. It opens from a new WhatsApp entry in the Agent section's Tools, right after Follow-ups, and from one row at the top of Settings → Connections.

## What was built

- **`whatsapp-page.tsx`**: the page is inside `AgentPagePane` (title "WhatsApp", `MessageCircle`), with its own scroller and a `max-w-[752px]` column at `px-4 py-6`. Every section waits for `GET /me/whatsapp`, so a linked member never sees a link button. While the status loads the page shows `Loading` "Cargando WhatsApp…", and a failed load shows `Failure`.
  - **Status (focal point):** one card holds the pill (in the link card's tones) and its single action. The card also shows "Número •••• 123" (last three digits only) and "Última sincronización" in a `<time dateTime>`, or "Aún sin sincronizar".
    - Not linked: the lead, "Lo que verá Alter", the four-option scope fieldset, the D-06 risk box and, directly below it, the page's only `default` button "Conectar mi WhatsApp" (W1).
    - Needs attention: the logout, replaced or other reason, with "Volver a vincular" as the only `default` button. It opens `LinkFlow`.
    - Switch off with a link: the org-off line. Every control is disabled except Disconnect.
    - Once connected, every control is `outline`, `ghost` or `link`.
  - **What Alter reads:** the same four radios. Narrowing opens the W3 confirm with "Mantener chats" focused; any other change saves at once with a toast. The section also shows "{n} chats elegidos" with "Elegir chats" (it mounts `ChatPicker`) and "Pedir a Alter que proponga los de trabajo" (it prefills the DM). The all and none modes show their line in place of the picker.
  - **History and retention:** two selects (1, 3, 7, 14, 30 days), stacked below 640 px and in two columns above. History options above the chosen retention are disabled and the hint says why. Lowering retention clamps history to it. "Guardar historial" is enabled only once something changed. Shortening retention first asks "¿Acortar a {n} días?" with "Mantener {current} días" focused.
  - **Sending:** a labelled `Switch` with its hint linked by `aria-describedby`. It is off by default and saves on change.
  - **Disconnect:** an `outline` button with `Link2Off` in `text-destructive-text`, the last control on the page. Its confirm has "Seguir conectado" focused and "Desconectar y borrar" as `destructive`. The revoked or unconfirmed result shows under the Status heading as `role="status"`.
- **`follow-ups.tsx`**: lists the agent's automations whose `source` is `personal_whatsapp` (filtered from `useAutomations("mine")`). Each row is at least 56 px tall and carries `data-testid="whatsapp-follow-up-row"` and `data-status`.
  - Line 1 is the rule text through `UntrustedText clampLines={2}`.
  - Line 2 reads "Cada {n} min · Activo" (plus "· Último: …" after a delivered or answered run), or "En pausa", or the disconnected pause.
  - Each row has a 44 px `…` menu with Pausar, Reanudar and Eliminar…. Pause and resume use the existing hooks and toasts, and Eliminar uses `DeleteAutomationDialog`.
  - The empty state offers only "Crear con Alter". There is no creation form and no automation create call (D-04).
- **Route and entries**:
  - `resolveAgentRoute` maps `/agent/<botId>/whatsapp` to `{ kind: "whatsapp", botId }`, and `whatsappPath` builds that path.
  - `agentOwnPage` renders `WhatsAppPage` beside the list.
  - `whatsappEntryVisible` returns true when the switch is on and the member is allowed, or when a link that paired is left.
- **Connections row**: one bordered row at the top shows "WhatsApp", the line, the pill and "Gestionar WhatsApp ›" (`min-h-11`). It links to the page for the agent `/agent` would open. The rest of Connections is untouched.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1: page and follow-ups | f873d3c3c (both suites failed: modules missing) | 713da64a9 (30 tests) |
| 2: route, entry, row | 46c6db618 (8 failing cases) | ce31682ce (51 tests with the existing entry suites) |

## Verification

- `pnpm exec vitest run whatsapp-page.test.tsx follow-ups.test.tsx`: 30/30 passed.
- `pnpm exec vitest run model.test.ts whatsapp-entry.test.tsx background-entries.test.tsx responsive-entries.test.tsx whatsapp-row.test.tsx`: 51/51 passed. The existing entries keep their order.
- The composer and DM suites (`composer-*`, `responsive-composer`, `private-bot-chat-view`) passed 40/40 after the prefill hook.
- `vitest run apps/web/components/{agent,connectors,messaging}`: 1,157 of 1,158 passed. The only failures are in 34-18's in-progress files (`personal-switch.test.tsx`, whose module did not exist yet, and one `settings.test.tsx` case for that switch).
- `pnpm --filter @ocw/web typecheck`: none of the errors are in this plan's files. The remaining errors are in 34-18's in-progress tests: `whatsapp-send-view.test.tsx` and `personal-switch.test.tsx`.
- Acceptance greps:
  - `data-testid="whatsapp-page"` in whatsapp-page.tsx and `whatsapp-follow-up-row` in follow-ups.tsx
  - `agent-entry-whatsapp` in fixed-entries.tsx
  - `whatsappPath` in connections-page.tsx
- Not run: `pnpm verify` (focused checks only, per the shared rules) and browser screenshots at 360, 768 and 1440 px. The web tests have no DOM. The 34-20 e2e plan owns the `0034-*` screenshots of the page, linked and not linked.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - Blocking] There was no way to prefill the agent DM's composer.** The plan assumed one existed ("the composer prefill used elsewhere"), but nothing in `apps/web` puts text into another page's composer without sending it.
   - Added `apps/web/lib/composer-prefill.ts`, an in-memory store modelled on `email-revision`. Each hand-over is bound to the viewer and conversation, expires after 2 minutes and is never in a URL or storage.
   - Added a 12-line consumer in `apps/web/components/chat/composer.tsx`. It appends the text, puts the caret at the end and never sends.
   - Both files are outside the plan's list. No parallel plan touches them. Commit 713da64a9.
2. **[Rule 3 - Blocking] `"whatsapp"` joined the `AgentPagePane` page union in Task 1** (the plan put it in Task 2), because the page cannot compile without it. Commit 713da64a9.
3. **Test fix during GREEN:** one assertion looked for a button's label inside its opening tag. It now matches the full button.

## Known Stubs

None.

## Threat Flags

None beyond the plan's register:
- T-34-17-01: the W3 confirms put the safe button first and focused, with tests.
- T-34-17-02: rule text goes through `UntrustedText`, and a markup-injection case is tested.
- T-34-17-03: there is no creation form, and the source check is tested.
- T-34-17-04: only `/me/whatsapp` is read.

The prefill hand-over carries only fixed copy and fills only the same viewer's composer in the named DM.

## Hand-offs

- **34-20 (e2e):** test ids are `whatsapp-page`, `whatsapp-connect`, `whatsapp-relink`, `whatsapp-choose-chats`, `whatsapp-ask-suggestion`, `whatsapp-history`, `whatsapp-retention`, `whatsapp-save-history`, `whatsapp-send-switch`, `whatsapp-disconnect`, `whatsapp-disconnect-result`, `whatsapp-confirm` (+ `-keep` / `-action`), `whatsapp-follow-up-row` / `-menu` / `-create`, `agent-entry-whatsapp`, `connections-whatsapp-row` and `connections-whatsapp-manage`.
- **34-15 (scope route):** the page's mode switch sends `{ expectedRevision: settingsRevision, mode, chats, suggest? }`. For `chosen`, `chats` holds the rows the server lists as allowed. For `all` and `none` it is `[]`.

## Self-Check: PASSED

- FOUND: whatsapp-page.tsx, whatsapp-page.test.tsx, follow-ups.tsx, follow-ups.test.tsx, whatsapp-entry.test.tsx, whatsapp-row.test.tsx, lib/composer-prefill.ts
- FOUND: commits f873d3c3c, 713da64a9, 46c6db618, ce31682ce
