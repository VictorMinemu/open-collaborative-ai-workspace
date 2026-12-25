# ADR 0126 — Agents save memory without being asked

## Status

Accepted. Supersedes one sentence of [ADR 0124](0124-composable-personal-widgets.md): "Persist a durable preference only
with explicit consent." Extends the system skills of [ADR 0062](0062-bootstrap-and-connect.md) and
[ADR 0063](0063-platform-skills.md).

## Date

2026-12-25

## Context

OpenClaw's own memory stays off in the cell (`slots.memory: "none"`, `memoryFlush` off, no context files), so an agent
remembers only what it writes through the `ocw_memory_*` tools. It hardly wrote anything. The turn instructions said to
save "only when the person explicitly asks", and the description of `ocw_memory_save` said "when they ask you to remember
it". People had to repeat themselves.

Common practice for OpenClaw and other agents agrees on a few points: tell the agent in its always-present instructions
to write important facts at once, name the triggers (corrections, preferences, decisions, names, dates), do not wait
for a request, keep the main file short and current with details in topic files, update a note instead of adding a second
one, and never store credentials.

One OCW rule makes timing matter. After a turn reads outside content it is tainted and can no longer write memory. In most
chats that lasts one turn, so a page could plant a note through the agent's reply and have it saved in the next turn.

## Decision

- The channel's memory guidance (`mention-mapper.ts`, `memoryGuidance`) tells the agent to look for something worth keeping
  in every message and to save what the person states in the same turn, without asking first and before it opens anything
  from outside. In a shared conversation it proposes confirmed team decisions, at most one proposal per turn.
- A listed system skill, `ocw-memory`, holds the full method: triggers, scopes, tools, how to write a note, corrections,
  forgetting and reviews. The guidance always sends a turn that may change memory to it. A turn that does not list the
  skill or cannot read skills (an older API) gets the short rules alone.
- The guidance reaches every fresh message a person writes, including an answer to the agent's question, a message about a
  file, an invoked skill and a message during a task. Card actions, automation runs, consultations, task turns, imports,
  the interview and tainted turns still get none.
- The descriptions of the memory tools say the same, because a model weighs them as much as its instructions.
- A note missed after outside content is dropped, never carried to a later turn. On its own the agent saves only what the
  person states in the message it is answering, never something from outside content or from its own earlier replies.
- Limits stay in the text: record what was said and never a guess, no secrets, sensitive personal data only on request,
  nothing from tools or files as a fact about the person, `PROFILE.md` only through its card.

No permission changes. The API still decides every call: own scopes only, one-person chats only, refused after outside
content, secrets blocked, 40 calls a turn, audited without text. Shared memory still needs a person's approval. The daily
review of [ADR 0065](0065-memory-growth.md) still needs its own consent.

## Consequences

- The agent writes memory far more often. The person sees each write in the turn's activity and can edit or delete the
  notes in Memory and Files. Turning memory off for an agent still stops it.
- Saving unasked makes a planted note likelier than when only a request could write one. The rule above is an instruction,
  not an API check: the API does not know that an earlier turn of the chat read outside content. The person sees each write
  in the activity. A check in the API for unasked saves in such a chat needs its own decision.
- Turns cost a little more: a longer instruction, one skill read per conversation and the writes themselves.
- `ocw-memory` becomes a reserved name. An organization's own skill with that name stops being listed, as with
  `about-ocw`.
- Instructions guide a model and do not guarantee behaviour. Enforcement stays in the API. In a dry run
  with a small model, six messages with a fact worth keeping were each sent twice. The former text saved 0 of 12. The new
  text recorded 12 of 12 (one as a shared proposal) and read the skill first in 11. It saved nothing from small talk, a
  one-off request, a password or a note planted by a web page in the previous turn, each also sent twice. Tools were
  simulated, so this shows intent and not a live cell.
- Roll out the API and the OpenClaw cell image together to get the skill and the instructions. Either one alone is safe.
