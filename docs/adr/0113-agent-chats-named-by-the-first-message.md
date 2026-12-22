# ADR-0113 · Agent chats are named by the person's first message, the DM included

**Status** Accepted

**Date** 2026-12-21

Supersedes only the first bullet of § 3 "Titles, emoji, list management" of
[ADR-0059](0059-agent-section-and-agent-chats.md) ("a person-started chat names itself after the first exchange"). The
model, the one-shot door, the billing, the closed emoji list and the rule that a rename or a picked emoji always wins
are unchanged.

## Context

ADR-0059 named a person-started agent chat after its first exchange: the titler ran only when the agent's first reply
landed, and the agent's DM (its first chat) was never named. In use, chats stayed "New chat" with 💬: a turn that
failed, was stopped or ran for a long time never produced the reply that started the titler, and every person's DM
kept "First chat" forever. The product rule is that a person's chats with their agent always get a name and an emoji
from what the person writes.

## Decision

- The titler starts when the **owner posts** in a chat whose title is still `pending`
  (`chatEvents.agentChatTitlePending`, scheduled after the post commits). It never waits for the agent.
- The prompt holds the chat's **first person message only** (cut to the title limit). The agent's words are never in
  it: they may carry outside content, and the person's words are what the chat is about.
- The agent's DM starts `pending` with the title "First chat" (shown as such until it is named). A data migration
  (`20261221172832_agent_dm_titles`) sets existing DMs that still have the untouched first-chat title back to
  `pending`, so the owner's next post names them from their first message there. A DM the owner renamed is untouched.
- A chat where only the agent has written stays `pending` until the person writes. Chats the agent or an automation
  named (`agent`) are not renamed.
- On a ChatGPT plan without a configured title model, the small model is a listed `luna`, else `mini`, else `nano`
  slug, else the chat's own (organization keys keep the cheapest priced model).

## Consequences

- A chat is named seconds after its first message, whatever the agent's turn does.
- One title call per chat, billed once to the owner (`agent_chat_title`), as before; failures keep the heuristic title.
- With no usable model for the owner (no organization key and no ChatGPT plan), chats keep their heuristic title and
  default emoji; the subscription account pool (ADR-0044) is still never used for titles.
