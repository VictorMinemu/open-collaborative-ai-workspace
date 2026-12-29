---
quick_id: 261228-wcf
status: complete
date: 2026-12-29
commits: [6f8ce27cc, 6d351b7e9, fe53eed66, dd43a6a62, 9c794bdce, 15f804106, 595b99b6c, ed1c54f8f, af33f5a87]
---

# Summary: chat titles, archiving and stuck chats

Point 15 of the 2026-12-28 OCW review. ADR-0156, migration `20270113090000_chat_titles_and_lost_turns`.

## Root causes

- **Titles**: the titler knew the owner's model and the pool's Work Zone accounts. A company with only **For bots**
  ChatGPT accounts had neither, and a chat that found no model was closed for good with the rule's title.
- **Archive**: hidden in a menu, archived chats only behind a search filter, Pending dismissed item by item.
- **Stuck chats**: no deadline on the socket's pong; a Redis or API restart lost events without closing the socket; a
  message written meanwhile lived only in the open component; a turn whose cell died blocked the queue for 30 minutes;
  a refresh that failed replaced the loaded chat with an error.

## Changes

| Commit | What |
|--------|------|
| `6f8ce27cc` fix(chat) | Pong deadline, reconnect on wake and network, replay by cursor, Redis loss closes sockets, device outbox with the same client message id, `lost_at` sweep and **Try again**, "Reconnecting…" pill. Migration. |
| `6d351b7e9` fix(api) | Trying a lost turn again ends its delegated work and keeps its case brief. |
| `fe53eed66` feat(api) | Order: owner's model, pool, the chat's own agent through OpenClaw `llm.complete`, rule's title. Owed titles retried every 5 minutes. Account pool warning and corrected texts. |
| `dd43a6a62` feat(web) | Archive and Restore button on the row, in the chat and in Pending; Archived entry; the first chat always stays. |
| `9c794bdce` fix(web) | Loaded content stays during an outage; a new chat's first message and in-flight messages survive leaving and reloading. |
| `15f804106` fix(api) | A slow cell's title answer is accepted for an hour, ten requests per pass. |
| `595b99b6c`, `ed1c54f8f` test(e2e) | Browser proof and the two older specs that archived the first chat. |
| `af33f5a87` fix(db) | The lost turn functions install last and only where the schema has the columns, so an upgrade from an intermediate schema works. |

## Left as is, on purpose

- A turn that answered but never reported `done` for over 3 minutes may show **Try again** until `done` arrives.
- A later message can overtake one still hanging in the same request (behaviour from before).
- Items of archived chats still count toward the first 100 rows the approvals page reads.
- `agent-section.spec.ts` "the first page opens private work…" fails on the base commit too (since `c919b17c4`).
- Questions of deleted agents stay in Pending (from before), without the Archive button.

## Rollout

Upgrade the API before the bots runtime, or both together. An older API refuses the new cell's `caps.titles`.
