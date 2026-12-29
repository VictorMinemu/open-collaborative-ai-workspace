---
phase: 34-personal-whatsapp-for-alter
plan: "14"
subsystem: web
status: complete
tags: [whatsapp, personal, pairing, chat-picker, privacy, mobile-first]
requires:
  - phase: 34-04
    provides: PERSONAL_WA_COPY + fill, PairQr / watchQr / cancelPair by basePath
  - phase: 34-07
    provides: the /me/whatsapp DTOs and routes, the pairing-code limits and their error codes
provides:
  - "apps/web/components/messaging/personal/api.ts: PERSONAL_ROUTES, PERSONAL_BASE, usePersonalStatus (+ invalidatePersonalStatus), useLink, usePair, usePairCode / requestPairCode, useCode / readPairCode, readPairQr, useCancelPair, useDisconnect, useChats / chatsUrl / readAllChats, useSaveScope (dryRun) + ScopeDryRun, useSaveSettings, useEditDraft, usePersonalSettings, useSavePersonalSettings, readPersonalStatus, pairIssue"
  - "LinkFlow({ language, onLinked, onClose }): mounted = open; sheet < 768, dialog >= 768"
  - "PairCode({ language, onStarted, onIssue }), PairCodeForm, PairCodeDisplay"
  - "ChatPicker({ language, suggested?, onSaved, onClose? }): mounted = open"
affects: [34-15, 34-16, 34-17, 34-18, 34-19]
tech-stack:
  added: []
  patterns:
    - "Personal WhatsApp data never enters the TanStack cache: usePrivateQuery reads, useAction writes, and a module-level listener set plays 'invalidate'"
    - "Stateful UI split into pure reducers and helpers plus static views, so the DOM-less web project can test them with renderToStaticMarkup"
key-files:
  created:
    - apps/web/components/messaging/personal/api.ts
    - apps/web/components/messaging/personal/link-flow.tsx
    - apps/web/components/messaging/personal/link-flow.test.tsx
    - apps/web/components/messaging/personal/pair-code.tsx
    - apps/web/components/messaging/personal/pair-code.test.tsx
    - apps/web/components/messaging/personal/chat-picker.tsx
    - apps/web/components/messaging/personal/chat-picker.test.tsx
  modified:
    - apps/web/components/messaging/personal-copy.ts
decisions:
  - "Each pairing (QR or number) first reads GET /me/whatsapp fresh and starts at that revision. A cancel bumps the revision, so a stale poll's revision would get a 409."
  - "The flow decides linked, stale and lost from the status poll. PairQr only receives `linked` or `waiting`, so a late poll at an older revision never ends a fresh pair. Only a newer revision means stale."
  - "Each pairing-code refusal gets its own sentence and one next step. Cooldown, organization limit and route limit hold the button for 60 s; WhatsApp unavailable for 30 s; writer_busy for 5 s. Too many numbers, or code pairing down (Redis, 503), offers 'Use the QR code'."
  - "The 'Chosen' filter lists the current ticks among rows already known, searched by name on the client. The baseline is every allowed chat (filter=chosen read to the end, at most 10 pages), so Save always sends the full set."
  - "linked calls onLinked (after the toast) in place of onClose; the caller unmounts both components to close them."
metrics:
  duration: "about 70 minutes"
  completed: 2026-12-28
actuals:
  tokens: 26100
  tasks: 3
  commits: 5
---

# Phase 34 Plan 14: Web hooks, the link flow, the pairing code and the chat picker Summary

A member can now link their own WhatsApp from a phone, using a pairing code, or from a computer, using a QR code. They then choose which chats Alter reads. Every personal WhatsApp call goes through one hooks file, and personal data never enters the shared query cache.

## What was built

- **`api.ts`** has one typed hook per call. Reads use `usePrivateQuery` and writes use `useAction`; writes never keep their variables. Every successful write reloads the mounted `usePersonalStatus` readers. The number goes only into the body of `requestPairCode`. `pairIssue` maps the 34-07 codes as follows:
  - `pair_cooldown`, `pair_numbers_limit`, `pair_org_limit`: their own sentences
  - any other 429 (the route limiter): `tooMany`
  - `pairing_unavailable` / 503: `codeUnavailable`
  - `whatsapp_unavailable`: `unavailable`
  - `writer_busy`: `busy`
  - `linked`: `alreadyLinked`
  - `not_*`: `off`
  - `invalid_phone`: the field error
- **`LinkFlow`** opens as a bottom sheet below 768 px, with the number tab first. From 768 px it opens as a `max-w-md` dialog: QR first with a fine pointer, number first with a coarse one. Both tabs are always there and each is 44 px tall. The flow carries `data-testid="whatsapp-link-flow"` and `data-method`, and focus returns to the opener.
  - The QR tab renders `PairQr` on `/api/v1/me/whatsapp`. Leaving the window hides the QR, cancels the pair and offers "Mostrar un código nuevo"; after the deadline it shows "Este código ha caducado". On a phone, a hint line points to the number tab.
  - Closing or unmounting cancels any pair that did not link. A request still in flight when the member switches tabs or closes is cancelled, not shown.
- **`PairCode`** is the number form: a `tel` field, the client check `^\+?[1-9]\d{7,14}$`, and read-only plus `aria-busy` while busy. The number is cleared as soon as the request is accepted, and it dies with the form.
- **The code display** shows `ABCD-EFGH` in 28 px mono with a spelled `aria-label` and a "Copiado" state for 2 s. The countdown follows the server's `expiresAt` with `aria-live="off"`. The code stays on blur. "Usar otro número" cancels the pair and returns to an empty field.
- **`ChatPicker`** opens as a bottom sheet (85dvh) below 768 px and a `max-w-lg` dialog above it.
  - Search runs on the server after a 250 ms debounce; Esc clears it.
  - Four `aria-pressed` filters, 50 rows a page with "Cargar más" and "Mostrando x de y". Rows are 44 px tall, and names go through `untrustedNodes` and truncate.
  - Suggestions are ticked and carry the "Sugerido" chip; the filter opens on "Elegidos".
  - At the 500 cap, unchecked boxes are disabled and the limit line shows. The bulk link acts only on loaded visible rows.
  - Save is disabled until something changes. Removing a chat that holds messages runs the dry run first, then asks "¿Quitar {n} chats?" with "Mantener chats" focused.
  - A 409 shows "Revisar cambios" and keeps the member's ticks that still exist. The sticky footer follows the `FOOTER_ROW` stacking.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1: hooks | typecheck-only task (the plan says the hooks are exercised by the Task 2 and 3 tests) | 90cdc62a8 |
| 2: LinkFlow, PairCode | both suites failed: modules missing | 2a1816667 (22 tests) |
| 3: ChatPicker | suite failed: module missing | 940ad0518 (11 tests) |

## Verification

- `pnpm exec vitest run apps/web/components/messaging`: 17 files and 119 tests passed after the security fixes. This includes `whatsapp.test.tsx` (the org pairing is unchanged) and `personal-copy.test.ts` (same keys and placeholders in ES and EN, no digit runs).
- `pnpm --filter @ocw/web typecheck` is clean, and `biome check` on the touched files shows no errors or warnings.
- Acceptance greps:
  - `queryKey`/phone: 0.
  - `"/me/whatsapp`: shows every route.
  - `localStorage|sessionStorage` in pair-code.tsx: nothing.
  - `untrustedNodes` in chat-picker.tsx: present.
- Not run: `pnpm verify` (focused checks only) and a browser screenshot at 360/768/1440. Neither component is mounted anywhere yet: plans 17 and 18 mount them, so the visual check belongs there.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - Blocking] The web tests have no DOM** (the same constraint 34-04 recorded). I tested the container choice by rendering `LinkFlow` with mocked media hooks and inline Sheet/Dialog stand-ins, because portals render nothing. The QR lifecycle runs through `watchQr` on the personal base path with fake targets and timers. State changes run through the exported reducers and helpers (`flowReducer`, `submitNumber`, `saveScope`, `afterConflict`, `bulkToggle`, `debounced`, `copyThenReset`), and views through static markup. Storage is checked with in-memory stubs.
2. **[Rule 1 - Bug] Disabled assertions were vacuous.** The Button and Input classes contain `disabled:` variants, so `/<button[^>]*disabled/` matched every button. All three suites now match the `disabled=""` attribute. This was fixed in 940ad0518; the link-flow and pair-code assertions from 2a1816667 were corrected there too.
3. **[Rule 3 - Blocking] `zod` is not a dependency of `@ocw/web`.** The dry-run reader and the ignored-answer reader are hand-written `Schema<T>` objects. Every other answer is parsed with the contracts schemas.
4. **Copy added in ES and EN** (asked for by the orchestrator; `personal-copy.ts` is not in the plan's list):
   - `flow.cooldown`, `flow.numbersLimit`, `flow.orgLimit`, `flow.tooMany`, `flow.codeUnavailable`, `flow.busy`, `flow.useQr`
   - `picker.changed`, `picker.review`, `picker.retry`, `picker.saveError`

   The existing `Failure` component has English-only words, so the picker words its own 409.
5. **Signatures:** `ChatPicker` adds `onClose?` and `PairCode` takes no revision (it reads a fresh one). The plan's hook `useChats({ q, filter, cursor })` keeps the cursor inside the hook and exposes it through `loadMore`.

## Coordinator security fixes (commit 2a81cbdf4)

The tests were written first: 2 new cases failed (`loadBaseline` was missing), then passed.

1. **Stale scope overwrite.** `loadBaseline` reads the scope revision (`GET /me/whatsapp` → `settingsRevision`) before it reads `filter=chosen`, and `base` stores `{ baseline, rows, revision }`. Save sends `base.revision` as `expectedRevision`, never the live polled value. When the live revision differs from `base.revision` (`scopeStale`), the picker shows the conflict and keeps Save disabled until "Revisar cambios" reloads the baseline. A successful save reloads the baseline too.
2. **Hidden consent grant.**
   - Alter's suggested ids are resolved to server rows before anything is ticked. `loadBaseline` reads `filter=all` page by page, stopping once every id is found or after 10 pages, and `remember` adds each found row to `known`.
   - `initialChosen` ticks a suggestion only when its row came back from the server. An id the server never returns is dropped.
   - `saveScope` sends only ids whose rows are in `known`, and works out what changed from that same set, so an unseen id can neither be granted nor trigger a save.
   - Save stays disabled while the baseline is loading.
   - A test proves that a suggested id the server never returns is never ticked or saved, even when it is forced into the selection.

## Hand-offs

- **34-15 (scope route):** the picker expects the `PUT /me/whatsapp/scope` dry run to answer `{ removedWithMessages: number }`; extra fields are allowed. It reads the save's answer loosely and reloads the status. It treats `filter=chosen` rows with `allowed: true` as saved and preselects rows with `suggested: true`. Those flags should hold in every filter.
- **34-17 / 34-18:** mount `LinkFlow` or `ChatPicker` to open them and unmount to close. `onLinked` replaces `onClose` on success. Pass the card's suggested chat row ids as `suggested`.
- **Linking state:** the "Vinculando…" state of UI-SPEC § 2.4 has no server signal today. The worker reports nothing between the phone accepting and `syncing`. The flow goes straight from the code or QR to linked.

## Known Stubs

None.

## Threat Flags

None. The surface is the one in the plan's threat model:
- T-34-14-01: state, one body, cleared; storage, URL and source checks in the tests.
- T-34-14-02: PairQr hides the QR and cancels the pair.
- T-34-14-03: `untrustedNodes`.
- T-34-14-04: dry run plus confirm with Keep focused.

## Self-Check: PASSED

- FOUND: api.ts, link-flow.tsx, link-flow.test.tsx, pair-code.tsx, pair-code.test.tsx, chat-picker.tsx, chat-picker.test.tsx
- FOUND: commits 90cdc62a8, 2a1816667, 940ad0518, 2a81cbdf4
