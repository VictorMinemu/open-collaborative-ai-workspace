# ADR-0151 · Messages between people through their agents

**Status** Accepted. Supersedes the "always confirm the draft" rule of [ADR-0122](0122-agent-written-work.md) for a
message the person explicitly asked to send. Extends [ADR-0119](0119-agent-first-coordination.md). Keeps
[ADR-0027](0027-agents-consulting-agents.md) unchanged: agents still consult agents only through `ocw_consult_agent`.

**Date** 2026-12-28

## Context

A person tells their agent "ask Guille if…" or "ask Nacho to send me…". Until now the agent wrote a draft, the person
pressed Send, and OCW stored a coordination case. The recipient's agent never heard about it. The recipient saw
"Víctor te avisa. No te pide ninguna acción", even when Víctor was asking for something, and nobody did the work.
People want their agent to handle such messages, with a rule per person: "whatever Nacho asks me, go ahead".

A colleague's text is outside content. Letting it start work with somebody else's access is the risk this decision has
to bound.

## Decision

### One request, one record

- A message from person to person is a coordination case with a relay row in `person_requests`. Its kind is `notice`,
  `question` or `request`. The API turns a `notice` that plainly asks for something into a question or a request, and
  no screen says "no action needed" again.
- A request goes from a member to a member of the same organization, by user id. Names are resolved by the API among
  the members the sender can already message. Ambiguous or unknown names come back as candidates.
- Each side has one standing chat with its own agent per counterpart (`openKey person:<userId>`). Later requests
  between the same two people land there. The answer goes back to the chat it was asked from.

### Trust belongs to the recipient

- `person_trust` holds one level per owner and person: `always` (work on it when it arrives), `ask` (default: show a
  card) or `notify` (only tell me). Nobody can store trust for somebody else or for themselves (RLS and a CHECK).
- It is set in three places: the card, Settings, or by chat. By chat, lowering the level is immediate. Raising it to
  `always` needs one sentence of the owner's own message of that turn that names the person as the one who asks and
  gives a standing permission ("whatever Nacho asks me, go ahead"). An answer ("tell Nacho it's fine"), a question, a
  limit or a condition is not one, and the card and Settings remain. Any other change needs a message that speaks of
  asking. A quoted, pasted, forwarded or tool-provided text never counts, and neither does what the model claims. A
  first name that is part of another member's name names nobody.
- A chat that holds a colleague's words is tainted, and its owner still answers there. In such a chat the API takes
  only what the owner typed in that turn: who hears from them, what is sent (at most a few joining words are the
  agent's), a yes, a no and a trust change. An answer also has to keep every word of theirs that carries meaning, with
  the same yes or no, or it waits on the card. A text the agent wrote itself, or an answer they did not say to send,
  goes to the card and waits for Send.
- The organization's bot policy has a maximum, `personMessages`: `always`, `ask`, `notify` or `off`. The effective
  level is the stricter of the two and is read again when the run starts.

### What an accepted request may do

The run is a turn of the recipient's agent, decided as the recipient, with trigger and origin `person_request`.

- It starts tainted, in its own OpenClaw session, with no memory, no profile and no chat history beyond the latest
  exchanges between the two people. The owner's instructions, skills, missions and running tasks do not travel with
  it. What the owner writes meanwhile waits for its own turn: a message is never steered into such a run, on the API
  or in the cell.
- It gets a closed tool set: workspace search and message recall restricted to what **both** people can read, web
  search and reading, the recipient's connected services, and the tool that answers this one request. It sees the
  names of those services, never the owner's account labels or keys.
- Every connected-service call that writes asks the recipient with the existing exact-action approval card, one card
  per call. `always` never answers that card. This covers writing to third parties, deleting and paying.
- Always out, whatever the trust: memory and profile, HR, the keychain and stored HTTP requests, passwords, the
  browser and its sign-ins, the sandbox, Files and attachments, Work Zone, schedules, connections, other agents, and
  messages to other people. A request can therefore never start another request: the depth is one.
- When the run used a service account that the sender may not use themselves, the answer waits for the recipient: they
  see it and tap Send. From that moment the request cannot reach the web, and reading any other account waits for the
  recipient's approval with the exact arguments on screen. Only the same account stays open. Text that looks like a
  secret is never sent.

### Answers and failures

- The API posts the answer in the sender's chat and says who answered: the person, or their agent. It starts no turn,
  and it taints later turns of that chat like any outside content.
- The recipient's standing chat keeps the request and the answer.
- When the run fails, stops, is lost or has no budget left, the request returns to the recipient's card and the sender
  is told once that it waits for the person, never why and never which trust level applies. When the recipient has no
  agent, the sender's agent learns it at once and offers the normal message.
- Delivery uses durable jobs with ids only, so the recipient does not have to be connected.

### Limits

60 requests per sender and day, 20 per pair and day, 10 open per pair, 800 characters per request, 6,000 per answer.
The home desk has the same limits: beyond them a message stays there and reaches no agent. Runs count on the
recipient's bot daily limit. Every request, decision, run, answer and trust change is audited with ids only.

### Meeting point with approvals by chat (ADR-0150)

This ADR adds no approval mechanism. A write inside a run is an ordinary tool approval of the recipient. If ADR-0150
lets a person answer such a card by chat, it applies here without changes. A trust level is never an approval scope.

## Consequences

- Removing trust stops future runs, including queued ones. It does not interrupt a run that is already working; Stop
  in that chat does.
- A run cannot attach files. It can answer with text and with links the sender can open.
- The draft card with its Send button stays for messages the agent only proposes.
- The API, web and OpenClaw channel builds must be deployed together. An older cell does not offer the new tool.
