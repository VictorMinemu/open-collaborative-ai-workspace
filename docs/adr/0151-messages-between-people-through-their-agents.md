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
- It is set in three places: the card, Settings, or by chat, in any words. Lowering it is immediate. Every change by
  chat leaves one line in that chat ("I'll do what Nacho asks without asking you") with **Undo**, which brings back the
  level there was.
- The organization's bot policy has a maximum, `personMessages`: `always`, `ask`, `notify` or `off`. The effective
  level is the stricter of the two and is read again when the run starts.

### What a person says in the chat: the model judges, the server proves

People dictate: long, without marks or capitals. The agent's model decides what they meant, as in
[ADR-0150](0150-permission-given-in-the-chat.md), and no list of accepted phrases exists. The API proves what the model
cannot be trusted with, on the same mechanism (`proveConsent`, `exchangeOf`, `approvalMeant`):

| The model says | The API proves |
| --- | --- |
| "They accept" or "they refuse" a request | The message is the person's own, current and in their private chat. It can only be about this request: the card was there before they wrote, that colleague has no other one in between, and if nobody is named, no other card, approval or question of the agent stands in between either. A yes carries no "no", condition or question. |
| "They trust X from now on" | The same proof of the message. No outside content was read in this turn. X is named in it (no matter the capitals or accents, "guille" is enough, a name that fits two members is not), or the chat is the standing one about X. |
| "Send this to X" | In a chat without outside words, nothing else: the agent writes it and it leaves. After outside words, the text is the person's own, taken by the API as they typed it, or a whole draft they just read under X's name and answered without a doubt. |

- In a chat that holds a colleague's words the model may have been led by them. There, standing trust also needs words
  that speak of every request to come, in the message or in the agent's last question that it answers, and for nobody
  else. So one yes never becomes a permanent permission.
- What a colleague wrote, an answer the agent wrote for one, and a message from another agent prove nothing: not a yes,
  not trust, not a draft the person read. The same exclusion now holds in ADR-0150's evidence.
- When a check fails the agent asks one short question that names the colleague, or the card waits. The person is never
  told to use certain words.
- The small word lists left in the API only find a reason to ask: a "no", a condition, "wait", somebody else to tell.
  None of them gives a permission.

We first built this on closed lists of accepted phrases. They were safe and failed people: "ok and whatever nacho asks
just do it" ended in a card, which was the complaint. A mistake of the model is bounded by the rest of this decision:
a closed tool set, only what both people can read, one card per write, the line with Undo, and Stop.

What the server cannot tell, and accepts:

- In a colleague's chat, a model led by their text may take a neutral message ("summarize what Sam wants") for a yes to
  that one request. It starts one run with the limits below.
- A wrong "no" is not checked: the colleague is told no, and the person sees it on the card.
- "Yes, and send Nacho the report", said to another question of the agent, names Nacho, so it can start their request.

`apps/openclaw-channel/src/eval/person-requests` measures the judgement with 28 dictated Spanish chats: standing trust,
one-off yes and no, conditions, "wait", thinking aloud, quoted colleagues, sending and not sending. It is opt-in and
uses a signed-in CLI. On 2026-12-29 the default models of Claude Code and Codex both got 28 of 28.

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
  per call. `always` never answers that card, and a note the owner writes when they refuse does not reach the run.
  This covers writing to third parties, deleting and paying.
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

- A trust level is never an approval scope. A write inside a run is an ordinary exact-action approval of the recipient,
  and a run can neither prove consent nor answer a card.
- A message the person asked to send needs no approval card and no second question.
- When a colleague's request and an approval card both wait, a yes that names neither decides neither: the agent asks
  which one. ADR-0150's answer gains the refusal `colleague_waits` for it.
- `ocw_teammate` makes the platform reserve 71 tools and leaves 57 for the catalog (ADR-0150 says 70 and 58).

## Consequences

- Removing trust stops future runs, including queued ones. It does not interrupt a run that is already working; Stop
  in that chat does.
- A run cannot attach files. It can answer with text and with links the sender can open.
- The draft card with its Send button stays for messages the agent only proposes.
- The API, web and OpenClaw channel builds must be deployed together. An older cell does not offer the new tool.
