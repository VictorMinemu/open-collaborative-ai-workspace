# ADR-0181 · After outside content, a separate model reads whether they asked for this session

**Status** Accepted. Supersedes, for starting a new Work Zone session (`work_zone.start`) only:

- [ADR-0026](0026-per-tool-approvals.md): a turn that read outside content could not propose a session.
- [ADR-0150](0150-permission-given-in-the-chat.md): after outside content, the API compared addresses and text.
- [ADR-0171](0171-a-yes-covers-an-order-the-card-cuts.md), rules 2 and 4: how a yes to that card was proved.

Every other kind of approval keeps those rules, and `consent-targets.ts` did not change. ADR-0157, 0059, 0060, 0151 and
0158 stand.

**Date** 2026-12-29

## Context

A person asked their agent, in plain words, to open a Work Zone session. They were refused because something from outside
Tandem had been read before:

- In the turn that read it, the plugin and the API refused even the card. Their answer was "ask again in a new message".
- That way out was false in many chats. A chat opened from such a turn, the answer to a question asked in one, or a
  colleague's message in the history give the next turn the same mark.
- In later turns the API compared text. A path such as `src/invoices.ts` was read as a link nobody had named, and any
  order the agent worded itself counted as unread.

Rules over words cannot tell what a person meant. The model of the turn cannot be trusted with it either, because it has
read the outside content.

## Decision

1. **The turn that read outside content always leaves a card.** It may propose, and the proposal is marked. The card or
   its review shows the project, the device and the whole order, and only there can it start. No words start it.
2. **In a later turn a separate model answers one question**: do the person's own words ask for exactly this session, now?
   This covers turns that only inherited the mark. It replaces every comparison of text for this kind.
   - It reads only what the API builds from its records: the person's last messages, what their agent showed them just
     before, whether the card was on screen, the exact action, and the other projects they could have meant. It never
     reads tool results, pages, files or a colleague's words.
   - Only the person's messages can ask for something. What the agent wrote, project names and the order travel in a
     separate structure as untrusted data.
   - It has no tools. Its answer is strict: `clear`, or `unclear` with what is missing (the request, the project, the
     device, the order).
3. **Its yes is necessary, never enough.** The answer is bound to one message, to the action's hash and to a digest of what
   it read. In the transaction that starts the session the API proves again the author, the conversation, that the message
   is fresh and nothing followed it, the right to create sessions, access to the device and the project, and that the turn
   read nothing in the meantime. The session starts in Ask first, as before.
4. **No clear answer means the card**, with what is missing written on it. That covers doubt, a contradiction, a late, cut
   or malformed answer, no model, an order with hidden characters or over 20,000 characters, and text with a secret, which
   never leaves for a provider.
5. **One answer per message and action, three per message, 7 seconds.** Nobody can ask again until a yes comes.
6. **The model is the one that names chats** (ADR-0114): the person's own small model, else the organization's subscription
   pool. No new provider. Each call is one `start_check` usage record. The audit `work_zone.start_checked` holds ids, the
   verdict and reason codes, never text.
7. **Marks stay.** A turn records whether its marks only came with it (`agent_turns.taint_inherited`). A trigger makes that
   false for good when any mark is written later, and rows from before read as "read here". The session keeps the mark
   unless the person typed the whole order themselves.
8. **What is still refused says why.** With nobody present, or in a watch's own chat, there is no proposal. The agent says
   so and points to Work Zone, New session.
9. **The review keeps the two voices apart**: "What you wrote", copied by the API, and "What your agent wrote", whole.

A chat no outside content ever entered works as before, without this call and without a card.

## Consequences

- One short model call before a start in chats that read outside content before. It costs a second or two, and without a
  model those starts need a tap.
- The judge can be wrong. Outside content cannot speak to it directly, but it can shape what the agent writes, and the
  judge reads that as data. A wrong yes still starts a supervised session, in a project the person may use, with an order
  they can read in it.
- The migration is additive. Without the new column the API could not tell "read in this turn" from "came with the chat".
- Deploy the API first, then the plugin. With an older plugin the turn that read outside content is refused in the cell as
  before.
- `apps/api/src/eval/start-check` measures the judge's instructions with real Spanish chats. It is opt-in and never part
  of `test`.
