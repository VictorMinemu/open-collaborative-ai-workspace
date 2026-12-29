---
phase: 34-personal-whatsapp-for-alter
plan: "06"
subsystem: messaging
status: complete
tags: [whatsapp, personal, baileys, worker, pairing-code, history]
requires: ["34-01"]
provides:
  - "PersonalFilter (apps/messaging-whatsapp/src/personal.ts): scope and window filter, names-only chat summaries, in-memory anchors, historyFrames/personalFrames/chatFrames, pairingCode(), sendPersonalText()"
  - "Personal mode in startSession: history and live traffic through the filter, early frames held until the verified identity, pn/lid mappings in memory only, receipts only for the session's own sends"
  - "Session API: setScope, fetchHistory, personalSend (worker frames scope, fetch_history, personal_send)"
  - "Peer port: requestPairingCode(phone, code?), fetchMessageHistory(count, key, timestampMs)"
  - "Pairing by code: one request on the first QR event, one code frame, PAIR_CODE_WINDOW_MS window, no QR frame"
  - "auth-state never persists creds.pairingCode, nor creds.me before registration (QR pairing unchanged)"
  - "Synthetic peer: FIXTURE_PAIR_CODE, FIXTURE_GROUP, signals pair_code, personal_history, personal_text, on-demand answers"
affects: [34-07, 34-10, 34-11, 34-15, 34-16]
tech-stack:
  added: []
  patterns:
    - "Filter inversion in the worker: org mode keeps observeIncoming byte for byte, personal mode routes the same events through PersonalFilter"
    - "Edits and revokes take fromMe and the author from the event envelope; a group sender is sent as its lid with the phone id as alias"
key-files:
  created:
    - apps/messaging-whatsapp/src/personal.ts
    - apps/messaging-whatsapp/src/personal.test.ts
  modified:
    - apps/messaging-whatsapp/src/lifecycle.ts
    - apps/messaging-whatsapp/src/lifecycle.test.ts
    - apps/messaging-whatsapp/src/socket.ts
    - apps/messaging-whatsapp/src/transport.ts
    - apps/messaging-whatsapp/src/worker.ts
    - apps/messaging-whatsapp/src/auth-state.ts
    - apps/messaging-whatsapp/src/auth-state.test.ts
    - apps/messaging-whatsapp/src/testing.ts
    - apps/messaging-whatsapp/src/testing-peer.ts
    - apps/messaging-whatsapp/src/peer.test.ts
    - apps/messaging-whatsapp/src/socket-peer.test.ts
decisions:
  - "In personal mode, pn/lid mappings never leave the worker as mapping frames (they name every contact and the API's reconcileMapping writes org contact rows); each item carries its own sender's participant and participantAlias instead"
  - "The worker generates the pairing code itself (CSPRNG, Baileys' alphabet without L) and passes it as Baileys' custom code, because 7.1.0's default alphabet includes L and the contract's code frame rejects it"
  - "creds.me is stripped from persisted creds only while a code was requested and the device is not registered (no account bound); without a requested code the creds persist exactly as before, so QR pairing is unchanged"
  - "fetch_history replies ack once the request reached the phone; the result arrives later as ON_DEMAND history through the same filter. Not allowed, no anchor, not verified or a failed request replies history_done { unavailable: true }"
  - "personal_send also refuses a chat outside the current scope (defence in depth; the API's approval stays the authority)"
  - "History downloads: only /v/t62.7114-24/<name>.enc on https://mmg.whatsapp.net, personal mode only; to be confirmed in the live pairing check"
metrics:
  duration: "about 15 minutes"
  completed: 2026-12-28
actuals:
  tokens: 13600
  tasks: 2
  commits: 3
---

# Phase 34 Plan 06: Personal mode in the worker, pairing code, on-demand history and personal send Summary

The pinned Baileys worker now has a personal mode. It keeps the member's own messages and groups, but forwards only chats in the member's scope and newer than the window. Everything else is dropped inside the container. Chat names go out in every mode. The worker links by QR or by an 8-character code, fetches older messages of an allowed chat on demand, and sends one approved message, groups included. The synthetic peer can drive each of these steps without a phone.

## What was built

- **`personal.ts`**: `PersonalFilter` with `allowed`, `accept`, `toItem`, `observe`, `summariseChats`, `history` and `takeFresh`, plus the in-memory `anchors` map (newest key and timestamp per chat, under both ids when an alias is known).
  - It drops status, broadcast, newsletters, bots, view-once and stubs.
  - Media becomes `photo`, `video` or `file` with only its caption. No URL and no bytes are kept.
  - Edits (protocol type 14) and revokes (type 0) take `fromMe` and the author from the envelope, never from the target key.
  - Text is clipped to 4096 characters and names to 100 (chats) or 80 (senders).
  - Each history set is capped at 500 messages per chat and 10,000 in total. Frames carry at most 100 items, with `more` on every non-final fragment.
- **`lifecycle.ts`**, when `opts.personal` is set:
  - `messages.upsert` and `messaging-history.set` go through the filter. The output is `chats` (names of new or historical chats), `personal` and `history_done` frames.
  - Mappings are applied to the alias map before the messages of the same set.
  - Frames that arrive before the verified identity are held, up to 1,024 frames, and flushed after `identity`.
  - New session methods: `setScope`, `fetchHistory` and `personalSend`. `personalSend` uses the same one-use ticket check as `send`, now factored into `consume`.
  - Org mode keeps `observeIncoming`, mapping frames and receipts unchanged.
- **Pairing code**: a personal start with `pairing` and a phone requests one code on the first `qr` event, which is the trigger the Baileys 7.1.0 docs recommend. It emits one `code` frame, never a `qr` frame, and resets the bounded sync to `PAIR_CODE_WINDOW_MS`. The number is removed from the session options at start, from the start frame in `worker.ts`, and from the closure right after the call and on stop.
- **`auth-state.ts`**: persisted creds omit `pairingCode`. While a code is pending they also omit `me` until `registered` is true or an account is bound.
- **`socket.ts` / `transport.ts`**:
  - Personal mode accepts HistorySyncType 0, 3 and 6, confirmed in the pinned protobuf: INITIAL_BOOTSTRAP 0, RECENT 3, ON_DEMAND 6.
  - It keeps the 256 KiB inline bound and caps a downloaded archive at 16 MiB.
  - The transport allows the history path on `mmg.whatsapp.net`, in personal mode only. No new host.
- **`worker.ts`**: passes `mode`, `scope` and `phone` from `start`, picks the personal transport, and handles `scope` (ack), `fetch_history` and `personal_send`.
- **Synthetic peer**:
  - `requestPairingCode` mutates the creds the way Baileys does and returns `FIXTURE_PAIR_CODE` (`ABCD2345`).
  - `fetchMessageHistory` answers with up to 3 older fixture messages of the requested chat as an ON_DEMAND set.
  - New signals: `pair_code` (registers and opens), `personal_history` (one 1:1 chat and `FIXTURE_GROUP`, three fixed texts) and `personal_text`.
  - Sends accept `FIXTURE_GROUP`. Existing signals are unchanged.

## TDD record (RED observed before GREEN)

| Case | RED | GREEN |
|---|---|---|
| personal.test (6 cases: all, chosen, none, edit/revoke/media, history names-only vs all, scope swap, batching) and 4 lifecycle personal cases | personal.test failed to import; 4 lifecycle cases failed | 07c68ec96 |
| auth-state pairing strip, lifecycle pair code / fetch_history / personal_send, socket-peer synthetic signals | 5 failed | 423bb23f4 |
| peer.test: the pinned release socket exposes both port methods | passed at once (guard on the real 7.1.0 socket, not new behaviour) | 423bb23f4 |

## Verification

- `pnpm exec vitest run apps/messaging-whatsapp/src` passes: 10 files, 52 tests. org-mode `incoming`, `lifecycle` and `peer` cases are unchanged and green.
- `pnpm --filter @ocw/messaging-whatsapp test` passes (52), `typecheck` is clean, `build` bundles, and `biome check` is clean (the 6 infos were already there).
- API int tests that run the real worker or the personal controller all pass: `whatsapp`, `whatsapp-ingress`, `whatsapp-send`, `worker-state` and `personal-ingest` (19 tests).
- `git diff --stat -- apps/messaging-whatsapp/package.json` is empty: no new dependency and no Baileys change.
- Not run: `pnpm verify` (focused checks only, as the shared rules ask).
- `pnpm --filter @ocw/api typecheck` fails only in `apps/api/src/modules/agent-channel/profile-propose.int.test.ts:277` (`"profile_heading_line"`). Another executor's in-flight phase 33 work owns that file, so it was not touched here.

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 1 - Bug] Pairing code alphabet**: Baileys 7.1.0 draws codes from `123456789ABCDEFGHJKLMNPQRSTVWXYZ`. The contract's `code` frame (`[0-9A-HJKMNP-TV-Z]{8}`) rejects `L`, so about 22% of default codes would have closed the wire. The worker passes its own CSPRNG code without `L` as Baileys' custom code and checks the returned value against the contract. **For the contracts owner:** widening the regex to accept `L` would let the worker drop the custom code.
2. **[Rule 2 - Security] No mapping frames in personal mode**: the org path emits every pn/lid pair. For a personal account that would send the phone number of every contact to the API, and `reconcileMapping` would write org contact rows. Personal mode keeps mappings in memory: up to 65,536 aliases, and a large set no longer stops the session. Each item carries only its own sender's ids. This is how the 34-01 hand-off "link the pn and lid before any message" is met: aliases are applied before the messages of the same set.
3. **[Rule 2 - Security] Receipts restricted**: in personal mode, `receipt` frames go out only for provider ids this session sent through `personal_send` (at most 256). Other receipts would name chats outside the scope.
4. **[Rule 2 - Security] Personal send scope check**: `personal_send` refuses a chat outside the current scope, its alias included, even with a valid ticket.
5. **[Rule 1 - Bug] QR pairing kept intact**: `me` is stripped only while a code was requested and the device is not registered. Without that condition the org QR flow would break, because Baileys never sets `registered` there and `account` marks the paired identity.

### Interpretations

- `history_done` uses the contract's `unavailable: true` (the plan wrote `unavailable: 1`).
- The anchor is the newest message per chat, as the plan says. An anchor-based on-demand fetch returns messages older than the anchor, so the newest pre-link message of a chat chosen later is not fetched. Live messages after linking arrive normally. The API can page with `before` for later pages.
- A chat first seen in live traffic is announced in a `chats` frame, with the sender's push name for one-to-one chats and no name for groups. Those are names only, as in research section 1.

## Hand-offs

- **34-07, 34-15**: the controller must send `scope` after `start` and on every change, and `fetch_history` per newly allowed chat. The reply is `ack` (results follow as `personal` and `history_done` frames) or `history_done { unavailable: true }` straight away. The worker does not pace requests, so the API must keep them about 2 s apart.
- **34-07**: the `code` frame is new on the controller side. The worker sends `code` instead of `qr` when the start frame carries `phone`.
- **34-11**: the reply to `personal_send` is `result`. A `refused` outcome can mean an org link, a reused or expired ticket, a chat outside the scope or an invalid permit.
- **34-16 e2e**: `e2e/support/messaging-control.ts` `PeerSignal` needs `pair_code`, `personal_history` and `personal_text` added (that file is outside this plan). The fixture group is `120363000000000001@g.us` and the fixture code is `ABCD2345`.
- **Live check**: the history archive path (`/v/t62.7114-24/…enc`) and the media host are assumptions (34-RESEARCH Pitfall 6). If WhatsApp serves another path or host, the download fails closed and no `history_done` follows for that chunk.

## Known Stubs

None.

## Threat Flags

None. No new host, endpoint or stored data. The history path is a new allowed path on the reviewed `mmg.whatsapp.net`, as T-34-06-03 plans.

## Self-Check: PASSED

- `apps/messaging-whatsapp/src/personal.ts` and `personal.test.ts` exist. Commits 07c68ec96 and 423bb23f4 are in `git log`.
