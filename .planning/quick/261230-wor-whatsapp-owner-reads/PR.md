# fix: the owner's WhatsApp questions read fresh messages, and an unavailable action says what works

## Why

Decision record: [ADR-0201](../../../docs/adr/0201-a-fresh-whatsapp-read-and-live-messages-before-the-first-choice.md).


Two production reports on v0.8.2, both in an owner's private chat with their personal agent:

- **B:** "any new message?" became one `ocw_whatsapp_read` call with `action: "new"`. Owner turns did not offer `new`,
  so `personal-whatsapp.ts` answered `not_owner_turn`. That sentence says WhatsApp works only "in your owner's own
  chats", and the agent told its owner the chat was not recognised as private.
- **A:** "what did people write today?" listed the allowed chats, then every read came back empty. Two causes:
  - The worker lives only inside sync windows. The read asked for a window *after* reading the database, so it always
    answered from stale rows. Every refusal returned before that request, so a refused question opened no window at all.
  - Messages that arrived between linking and choosing chats were dropped as out of scope and lost for good, because
    only history was held until the member chose.

## What changes

**Reads in owner turns**
- `new` is offered in the owner's own turns. It returns the newest incoming messages of all allowed chats, newest first,
  with optional `since`. It never reads or moves a follow-up cursor (`readRecent`). Limits, scope, taint and audit are
  the same as `read`.
- When the last sync is stale, an owner's read joins the link's one sync window and waits for the worker to drain. The
  wait (`FRESH_WAIT_MS`, 20 s) sits inside the plugin's 35 s call limit, runs outside any transaction and holds no turn
  lock. Questions in a burst share one window (`PersonalWindows.ready`, `MAX_LIVE`). Nothing opens a window per
  question. The cell allows longer tool calls (browser 65 s, sandbox 85 s).
- A Stop aborts the cell's request. The route ties the closed socket to an `AbortSignal` that ends the wait at once,
  so nothing is read or claimed. Before this, the wait ran its full 20 s and the stopped turn was refused afterwards.
- When the window doesn't catch up in time, the answer says it is still syncing and up to when it is complete.
  `syncing: true` only for a real sync on a connected link: the wait ran out, no free worker slot (`PersonalBusy`), or
  the window ended before it caught up (another follows). A denied, skipped or missing window, or a link paused or in
  attention, answers `syncing: false` with the last sync and where the link stands.
- A paused link (company switch or access) is never synced by a question, as the screens promise ("Agents stop reading").
  The answer says reading is paused and nothing newer than the last sync arrives.
- Stale means last synced more than two minutes ago (`STALE_MS`); the ADR says the same.
- **Messages that could not be decrypted (the 7 / 4 / 0 case).** The view-3 status carries `undecrypted`: incoming
  messages (direct or group, never the member's own phone) the link's workers could not decrypt since the owner was
  last told. The worker now sends its counts before `drained`, so a wait that caught up knows them. The plugin says
  first, as a fixed sentence: "N messages arrived that this link could not read; it is not known which chat they are
  from. Tell your owner to check them on the phone; never say there are no messages, and never place them in a chat."
  The count lives in the API's memory across windows (it survives a window closing between two questions) and is
  cleared by the owner's answer that carried it. It does not survive an API restart; that needs a column (not in this
  PR: proposed separately).
- A stale link asks for a sync before anything is read. An `action_unavailable` refusal asks too.

**Refusals and status (plugin view 3)**
- A plugin that sends `x-ocw-whatsapp-view: 3` (on reads and drafts) gets the new `action_unavailable` code. Its
  sentence lists the actions that do work in this turn.
- The view-3 status also carries `currentAt`, `syncing`, `link`
  (`connected | paused | reconnecting | attention | relink`) and the owner's `timeZone` when they set one.
- The plugin opens every read with "complete up to …" or "still syncing … never say there are no messages". The time is
  in the owner's zone, with the date when it is not today there. Without a zone, it is the full date-time with its zone
  for the agent to convert.
- It advises linking again only in the `relink` state (logout, replaced, no device slot), per ADR-0196.
- `not_owner_turn` is kept only when the turn offers no WhatsApp action at all.
- Older plugins (v0.8.2/v0.8.3, view 1–2) get the same sentence under `not_owner_turn` and a status without the new
  fields. Their strict response parse stays intact.
- The tool description says which action works in which turn.

**Nothing dropped silently**
- ADR-0201: live messages are held in memory only until a never-chosen link's **first** choice of chats. The API sends
  `holdLive` only for the first settings revision, scope `chosen` and no allowed chat. At that choice, the chosen chats'
  messages are released and the rest are deleted (`discarded_live`, a count). After it, a live message from a chat that
  is not allowed is dropped and counted (`out_of_scope`), as before.
- Held live messages are wiped when the session ends: window close, disconnect, or new owner. They are never written to
  disk, logs, audit or trace (counts only). A delete or edit seen before its message applies first (`#settle`, the gate
  history uses), so a deleted message is never held and an edited one is held as edited.
- A direct-chat message that is out of scope and whose other id (phone number ↔ lid) is unknown is counted as
  `unpaired`.
- The API's drops are counted per reason in the window and progress audits, as counts only: `scope_none`, `no_chat`,
  `not_allowed`, `no_author`, `before_window`, `expired`, `revoked`.
- The start frame announces `frames: 3`. A worker started by an API that announced `frames: 2` leaves out the three new
  trace words.
- A refused read already audited its fixed action word (`bot.tool_call.metadata.action`); a test now pins it.

## Tests

Written first, **not run yet (tests paused on the dev Mac)**:
- `apps/api/src/modules/agent-channel/personal-whatsapp-fresh.int.test.ts`:
  - A connected link with a stale sync, and messages queued in the fake worker: the owner's first `new` returns them.
  - A burst of questions joins one window.
  - A timeout says it is still syncing and up to when.
  - A view-2 answer has none of the new fields.
  - `action_unavailable` lists the actions that work, opens the window, and audits the action word.
- `personal-whatsapp.int.test.ts`: the owner's `new` is allowed, incoming only, newest first, never from a hidden chat.
- `personal-window.int.test.ts`: per-reason ingest counts in the window audit, with no chat ids.
- `personal-ingest.int.test.ts`: the start frame announces `frames: 3`.
  - A Stop during the wait rejects at once, with nothing claimed.
  - 7 arrived, 4 undecrypted, 0 stored, window closed before the question: the answer carries `undecrypted: 4`, no
    message, not syncing; the next answer no longer carries it; the window audit has the same counts.
  - No free slot → syncing; a window that could not open → not syncing; a paused link → no window, no sync job, paused,
    not syncing, up to its last sync.
  - An older worker image that refuses the newer start: the read answers syncing with the last sync, the link is not
    marked attention, the close is audited `older_worker`, and the next worker gets `frames: 2` without `holdLive`.
- `apps/messaging-whatsapp/src/personal.test.ts`:
  - Live messages are held until the first choice: the chosen chats' are released, the others are deleted and counted.
    A later choice brings nothing back. After the first choice, nothing is held.
  - A link whose chats were chosen already holds no live message.
  - A live message deleted before the member chose its chat is never released.
  - A delete or edit seen before its live message: nothing for the delete, the edited text for the edit.
  - `wipe` forgets held history and held live messages alike.
  - `unpaired` is counted.
  - `forApi` for frames 2 and 3.
- `apps/messaging-whatsapp/src/lifecycle.test.ts`: one test per wipe case (window close, phone disconnect, lease to
  another owner), plus the first-choice release and delete through a real session.
- `whatsapp-offer.test.ts`; `agent-channel.test.ts` and `messaging.test.ts` (contracts: `timeZone`, `holdLive`); `api-client.test.ts` and `whatsapp-tools.test.ts`
  (plugin): the view-3 header on reads and drafts, the freshness lines in the owner's zone or as full ISO, `since`, and
  `action_unavailable`.

## Verification (local, on origin/staging 57f724631 + #272)

- tsc: contracts, messaging-whatsapp, openclaw-channel, api, all clean.
- Unit (`--maxWorkers=2`):
  - messaging-whatsapp: all 13 files, 247 tests;
  - plugin (whatsapp-tools, api-client, plugin-contract): 259;
  - contracts (agent-channel, messaging) and whatsapp-offer: 67.
- Integration, one file at a time:
  - personal-whatsapp-fresh 8, personal-whatsapp 15, personal-window 20, personal-ingest 20;
  - controller callers: personal-pair-code 18, personal-send 19, personal-retention 6.
- After the review fixes (undecrypted count, what a failed wait says, paused links, `STALE_MS`), tsc again clean and:
  - unit: lifecycle 27, personal-history 24, whatsapp-tools 16, plugin-contract 183, contracts agent-channel 41;
  - integration: personal-whatsapp-fresh 12, personal-window 20, personal-whatsapp 15, personal-send 19.
- No migration.

## Risk

- An owner's read can take up to 20 s longer when the link is stale. It is bounded and never holds a transaction.
- Held live messages use memory in the worker only, under the existing 20,000 messages / 8 MiB cap, and only until the
  first choice.
- **Half-finished deploy (an older worker image):** its strict parse refuses a start with `frames: 3` or `holdLive`
  and closes the wire before any frame. Without care that close reads as a lost link: status `attention`, reason
  `lost`, `automatic` off, and the agent would say WhatsApp needs attention. The worker's `ready` frame carries no
  version, and adding one would break the other direction (an older API strict-parses `ready`). So the API reads a
  close within 5 s of a newer start, with no frame and no close reason, as that refusal:
  - the lease is released as at a window's end, so a verified link is `connected` again (audit
    `messaging.whatsapp_closed`, reason `older_worker`); a pairing in progress still ends in `attention`, so the member
    can retry at once;
  - for 10 minutes personal workers start with the ADR-0190 frame (`frames: 2`, no `holdLive`);
  - a read waiting on that window answers `syncing: true` with the last finished sync as `currentAt`, link
    `connected`, and the next window (the sync it requested, or the next question) works on the older image.
  A worker that answered any frame is judged as before, so a real loss still shows `attention`.
- This conflicts with `feat/whatsapp-phone-retry`: both add trace words and a start-frame field. Whichever merges
  second rebases.
