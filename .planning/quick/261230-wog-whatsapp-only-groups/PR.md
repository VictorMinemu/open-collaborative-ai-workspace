# fix(messaging): WhatsApp shows one-to-one chats, history and voice notes, and the agent says what is true (ADR-0190)

## Problem

A member allowed every chat. The agent saw about 340 chats, all of them groups, with no messages and no one-to-one
chats, and told them to link again. Linking again changed nothing.

## Causes

1. **Contacts that came late were lost.** The phone shares the contact collection's key late. Baileys 7.1.0 blocks
   the collection until the key arrives, then syncs it again. By that time the worker had stopped watching. The API
   also counted a group's subject as a contact name, so it never asked again.
2. **History of chats allowed after linking was dropped.** Anchors lived only in worker memory. Under "all", 340
   chats without an anchor were each asked for history. Each request failed, two seconds apart, for about 11 minutes,
   and kept the window open.
3. **Voice notes and stickers were dropped.** There was also no count of why a message was not kept, and the trace was
   written only when the window closed.
4. **The read answer carried no status,** so the model invented the relink advice.

## What it does now

- **Contacts:** the worker watches the contact collection for the whole session when the first read found none, on
  the exact path WhatsApp answers (the allow-list is unchanged). The API asks for names again until a chat has a
  contact name.
- **History of chats not chosen yet:** it waits in worker memory only (bounded, session only, never written). It is
  released when the member allows the chat. Deletes and edits apply to the held copy and to later history pages,
  allowed or held.
- **Anchors:** each chat's newest message key (no text) is sealed per chat in the API, newest wins, and purged with
  the chat. History requests go only to chats with an anchor: at most 50, the most recently active first. Chats
  without one send nothing, and history is "unavailable" at once.
- **Message kinds:** voice notes, stickers and other items are kept by kind without text.
- **Trace counts:** the trace counts why each message was or was not kept (`kept`, `out_of_scope`, `before_window`,
  `own`, `no_text`, `held`, `released`, `anchors`, undecrypted by kind). A `messaging.personal_window_progress` audit
  is written while a window is open, once a minute at most.
- **Agent read:** the read carries every kind and a status (oldest readable message, history state, contact names).
  The plugin renders the status as fixed sentences outside the envelope. One sentence always says that linking again
  does not bring older messages back.
- **Mixed versions:**
  - An older API never receives anchors, new kinds or new trace words: the worker gates them on the start frame's
    `frames: 2`.
  - An older plugin gets the older read shape: the new kinds arrive as `file` and there is no status. The newer shape
    needs the `x-ocw-whatsapp-view: 2` header.
- **Link screen:** it now says that unchosen chats' messages wait only in memory.

## Migration

`20270207100000_personal_whatsapp_anchors` is additive: the `anchor_id` column with its foreign key, and a wider kind
check. The rollback is in the migration header.

## Tests (local)

- Unit:
  - contracts, plugin and worker: 4,984 tests (301 files).
  - The real-Baileys harness covers late key, held release, older API, and restart with a stored anchor.
  - Web messaging components: 172 tests.
- Integration (ephemeral PostgreSQL): `personal-ingest`, `personal-window`, `personal-scope`, `personal-retention`,
  `personal-read`, `personal-isolation`, `personal-pair-code`, `personal-send`, agent-channel `personal-whatsapp`,
  `migration-order`.
- Refused cases:
  - An org link sending anchors.
  - Another member, or another organization, reading anchors.
  - An anchor bound to another chat.
  - A chat the scope does not allow, even with an anchor.
- `pnpm verify` and e2e were not run.

## Needs a real phone

- `undecrypted_phone` on a fresh pairing.
- Whether the history notice arrives.
- On-demand history from a stored anchor.
- Contacts arriving late.
