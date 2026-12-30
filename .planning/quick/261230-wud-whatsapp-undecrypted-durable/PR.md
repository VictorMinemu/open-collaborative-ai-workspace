# fix(api,messaging-whatsapp): the undecrypted count survives a restart, and a message read after a resend is not mentioned

Stacked on #281 (`fix/whatsapp-owner-reads`). Base for review: `7f872f70e`.

## What changes

ADR-0201 (#281) tells the owner how many incoming WhatsApp messages could not be decrypted. #281 kept that count in
API memory per link. It was lost on an API restart, and a message that decrypted later, once its sender sent it again,
was still counted.

1. **Stored count.** `app.messaging_personal.undecrypted_untold int not null default 0`, checked to stay within
   0 … 1,000,000. It replaces the in-memory per-link counter (`PersonalWindows#unreadable`,
   `MessagingService.personalUnreadable` and the read's `unreadable` dependency are removed).
   - A window adds up its count in memory and writes it once: when it drains, with its own owner-only update, and when
     it closes, inside the close's existing `last_sync_at` write. The count is written before a read waiting on that
     window is released, so `catchUp` then reads the value already stored.
   - The owner's view-3 answer reads the column and takes off only what it told:
     `greatest(0, undecrypted_untold - n)`. That runs in the answer's own transaction, so it commits with the answer or
     not at all. Because the update is relative, any that a window stored in the meantime stay counted for the next
     question. #281 subtracted after commit; this version has no window where the answer committed and the count did
     not come off.
   - Only incoming ones count, as before (`undecrypted_direct` + `undecrypted_group`, never `undecrypted_phone`). A
     colleague's turn reads nothing (the column inherits the table's `owner_only` and `owner_restrict` policies).
2. **Recovered messages.** The worker remembers in memory the ids of incoming messages it could not decrypt, at most
   2,000, oldest first out, cleared when the session stops. When one of them later arrives decrypted (same id, a message,
   not the ciphertext stub), it counts it under the new trace word `undecrypted_recovered`. That is a count only: no id
   leaves the worker. The API subtracts recovered ones from the window's count, and the column never goes below 0.
3. **Gated behind `frames: 4`.** The start frame now takes `frames: 4`. A worker sends `undecrypted_recovered` only to
   an API that announced 4 (`PERSONAL_TRACE_V3` for 3, `PERSONAL_TRACE_V2` for 2, as before). An older API never
   receives it.
   - The older-worker fallback from #281 now steps down one version per refusal. A worker image from #281 refuses
     `frames: 4`, so the next windows get `frames: 3` with `holdLive`. An image older than that refuses 3 as well and
     gets `frames: 2` without `holdLive`. A worker of the previous release keeps everything it reads during a
     half-finished deploy.

## Migration

`20270209100000_personal_whatsapp_undecrypted`: one additive column plus a check. It is independent of every other
pending migration (the migrator applies by name, so it may land before or after #266's `20270209090000`). It is
registered in `migration-order.int.test.ts` (`OURS`) and in `upgrade.int.test.ts` (the constant, `HEAD_ONLY`, the
second list). Rollback (as `ocw_migrator`): drop `messaging_personal_undecrypted_check` and the column, then delete the
migration row.

## ADR

ADR-0201 is accepted and not edited. This PR keeps its decision (a number, never a chat, owner's turns only) and only
changes where the number lives and what lowers it. No new ADR.

## Tests (focused, one file at a time)

- `packages/contracts/src/messaging.test.ts`: frames 4 is personal-only, there is nothing past 4, the recovered word
  parses, V3 and V2 exclude it.
- `apps/messaging-whatsapp/src/release-log.test.ts`: someone else's undecrypted key is handed to the session; a key
  from the member's own phone is not.
- `apps/messaging-whatsapp/src/personal.test.ts`: `forApi` frames 4 keeps the word, frames 3 and 2 drop it.
- `apps/messaging-whatsapp/src/lifecycle.test.ts`:
  - a message not decrypted, then resent and read, counts as recovered once, with no id or chat in any trace;
  - frames 3 and 2 never get the word;
  - the remembered ids are bounded.
- `apps/api/src/modules/agent-channel/personal-whatsapp-fresh.int.test.ts`:
  - 7/4/0, told after an API restart (a new controller), and told once;
  - a resent-and-read message is not mentioned, and the count never goes below 0;
  - only what an answer told comes off;
  - the 1,000,000 cap and the column check;
  - a read that waits on the window sees the stored value;
  - only the owner reads or changes the count;
  - the older-worker ladder 4 → 3 → 2.
- `apps/api/src/modules/messaging/personal-ingest.int.test.ts`: the start carries `frames: 4`.
- `packages/db/src/migration-order.int.test.ts`, `apps/api/src/upgrade.int.test.ts`: migration order and upgrade.
