# ADR-0156 · Chats are named by their own agent, archived in one tap, and recover from a lost connection

**Status** Accepted

**Date** 2026-12-29

Partially supersedes, only where stated below:

- [ADR-0113](0113-agent-chats-named-by-the-first-message.md) and
  [ADR-0114](0114-agent-chat-titles-on-the-subscription-pool.md): "no usable model keeps the heuristic title" is no
  longer the end of it (the chat's own agent is asked, and the title stays owed);
- [ADR-0060](0060-approvals-notices-and-questions.md): the approvals inbox leaves out what waits in a chat the
  person archived.

## Context

Three things were reported by the people who use the product every day.

1. **Chats had no title.** A company whose bots answer with a ChatGPT account signed in **For bots** has no
   organization key, no member plan and no **For the Work Zone** account. The titler (ADR-0113, 0114) knew only those
   three, so every chat kept the person's first words. The tokens of a **For bots** account live only inside OpenClaw
   (ADR-0006, ADR-0044), which is right and stays so.
2. **Chats could not be put away.** Archive existed behind a menu, archived chats could only be found by switching on a
   filter inside search, and what waited in a chat could only be dismissed one item at a time.
3. **Chats got stuck.** A half-open socket was never noticed, a restart of Redis or the API lost events silently, a
   message written meanwhile lived only in the open component, and a turn whose cell died read "working" for 30 minutes.

## Decision

### 1. The chat's own agent names it, and a title is owed until a model answers

- Order: the owner's model → the organization's pool (ADR-0114) → **the chat's own agent** → the rule's title from the
  first message.
- The API publishes `agent.chat_title.v1` on the cell's stream: the same instructions and the same single input (the
  person's first message) as the other two paths. The plugin runs **one plain completion** with OpenClaw's
  `runtime.llm.complete`, on the model and sign-in the bot already answers with. No tools, no session, no memory, no
  turn. The credential never leaves OpenClaw. `plugins.entries.ocw.llm.allowAgentIdOverride` is the one switch it needs.
- The answer comes back on `POST /agent-channel/v1/chat-titles/:requestId/result` (cell token). The request id is derived
  from the chat and the attempt, so only the open request of that chat and bot is accepted. The API parses the answer
  exactly as it parses its own and stores it with the same conditional update: a rename always wins.
- Metered once, as the bot's usage (`agent_chat_title`), with the model the API knows the bot has. The cell sends counts.
- Only a cell that announced `caps.titles` is asked.
- A title nobody could be asked for is **owed**: `agent_chats.title_retry_at`. A tick (`agent_chat.title_sweep`, every
  5 minutes) asks again for chats used in the last 90 days, so chats left without a title get one after an account is
  added. At most three calls a model was really given (`title_attempts`); waiting for a model costs nothing. The cell
  names one chat at a time, so a pass asks for at most ten and an answer is waited for up to an hour.
- **Settings › Account pool** says it when nothing there can name chats (`AccountPoolView.namesChats`), and each kind of
  ChatGPT account says whether it names chats.

### 2. Archive is one tap, and archived means put away

- Archive and Restore are a button on the row and in the open chat, on every screen size, besides the menu. The end of
  the list always leads to the archived chats, and search covers them.
- Archiving stops nothing, declines nothing and deletes nothing. What was already waiting in that chat leaves the
  person's inbox and its count, and is back when the chat is restored. Its own expiry still applies.
- Any new message in the chat, which includes the card of a new request or question, brings it back to the list.
- The agent's first chat is the DM every notice and wake-up lands in: the API refuses to archive it (409).
- Only the owner sees or changes any of this. Nobody else's inbox changes: an approval others may also decide still
  waits for them.

### 3. A connection that dies is noticed, and a turn that dies says so

- The realtime client expects an answer to its ping and reopens a silent socket; it also reconnects when the computer
  wakes or the network returns. When the API loses Redis it closes its sockets, so clients replay by cursor instead of
  keeping a gap. The desktop signs out only when the server says the session is invalid, never on a transient error.
- What a person sends waits in an outbox on that device and is sent when the connection is back, with the same client
  message id: the API stores it once. It keeps waiting when the person moves to another chat or reloads the page. The
  first message of a new chat waits the same way and opens that chat once.
- The web says "Reconnecting…", never "Request failed", while that happens. What was already on screen stays there: a
  refresh nobody answered is not an error of the screen and is repeated once the server is back.
- A turn whose cell has given no sign of life is marked `lost_at` by a tick (`agent_turn.lost_sweep`): the queue moves on
  and the person sees it with **Try again**. Lost is not failed and not stopped. Trying again ends the lost turn's
  delegated work exactly as Stop does, then delivers the same message as a new turn, decided afresh with the asker's
  current rights.

## Consequences

- A company that runs only on **For bots** accounts gets titles, with no new account and no credential moved.
- A title may spend a little of the bots' plan. It is visible as that bot's usage.
- **Rollout order:** upgrade the API before the bots runtime, or both together (the default in compose). An older API
  refuses the new cell's `caps.titles`. A new API with an older cell simply does not ask it.
- Hiding an archived chat's items means a person can put away a request that later expires. That is what archiving
  asks for; nothing is ever approved or declined by it.
- One migration (`20270113090000_chat_titles_and_lost_turns`): additive columns and indexes. It marks recent chats that
  only have the rule's title as owed, and restores any agent's first chat that had been archived.
