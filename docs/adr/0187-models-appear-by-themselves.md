# ADR-0187 · New models appear by themselves, and work

**Status** Accepted. Builds on [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md) (the gateway is still the only place that
builds a model) and [ADR-0006](0006-subscription-sign-in-inside-the-cell.md) (a ChatGPT plan's tokens stay in the bots' runtime).

**Date** 2026-12-30

## Context

The models a company could give its bots were a list written by hand in our code. A new one needed a release. What a
model reads was decided by five regular expressions that named versions, so each release of a provider broke pictures
until somebody noticed. And the bots' runtime runs badly what it does not ship. On the pinned OpenClaw 2026.9.7, checked
against a local provider: a new Claude is sent `thinking: disabled`, which the newest ones refuse. A new GPT on a key goes
through Chat Completions, where the newest ones take no tools. A new GPT on a ChatGPT plan is an "Unknown model".

What each provider says about its models, on 2026-12-30:

| Source | Says |
| --- | --- |
| Anthropic `GET /v1/models` | pictures, PDFs, limits, efforts, thinking, and when a model retires |
| OpenAI `GET /v1/models` | an id, a date and, for some, a retirement date |
| OpenRouter `GET /api/v1/models` (public, no key) | what a model reads and writes, tools, limits, efforts and price, for every author |
| ChatGPT plan, the Codex list | what the plan has: pictures, limits, efforts |

## Decision

### Every day, each connected provider is asked

- `modules/provider-models` runs on pg-boss: a tick every six hours finds organizations with a list older than twenty,
  and queues one job for each, spread over half an hour. Connecting a provider or replacing its key asks at once. So does
  **Check now**.
- It only reads lists, with the organization's own credential, through `lib/egress.ts`. It never calls a model, and never
  logs an answer or a key. A provider that is off is not asked.
- For a ChatGPT plan the question goes to the bots' runtime (`models.check.v1`), which holds the sign-in, and only the list
  comes back. With several accounts, a model counts when every account that answered has it.
- The last good list is one row per organization and provider (`app.provider_model_lists`, RLS). An error writes the
  time and a reason from a closed set, and nothing else. An empty or odd answer is an error.
- An `openai-compatible` server is not asked: there is no common way to describe its models. They are added by hand.

### What a model accepts comes from whoever publishes it

One function, `modelCapabilities` in `@ocw/contracts`, answers for bots, AI chats, the bots' runtime and the web:

1. what the provider declares;
2. what the public catalogue declares, for what the provider leaves out;
3. its family, with no version in it: a GPT of generation five or later and any Claude read pictures. Families known not to
   are named (`cyber`);
4. nothing, for a family nobody knows.

The same order gives limits, efforts and price. A model whose name or declared output is not conversation (voice,
pictures, embeddings, moderation and so on) is never offered, nor is a dated copy of another.

The catalogue is OpenRouter's public list, read at most once a day per installation without any company data.
`OCW_MODEL_CATALOG_URL` points at a mirror, and `off` stops it. The lists in our code are only where an
installation without a network starts.

Audio is described and never sent. Today only one GPT reads it, and only through the Responses API. Recordings are still
read as text ([ADR-0164](0164-recordings-to-text-on-the-cpu.md)).

### A new model is offered. Nobody's model changes

- New models are turned on by themselves. The administrator can switch that off per provider, and turn off any model.
- It must be the latest of its line (`claude-opus`, `gpt-sol`) and released within 180 days. Through OpenRouter, only the
  next of a line the company already uses.
- A line the administrator turned off stays off, its next versions too.
- No bot, chat or automation changes model, and the default for new bots does not move. Auto never picks a model until an
  administrator has saved the list with it.
- On a key it says that it is billed to the organization, and every limit counts it. When the company caps the daily cost of
  its keys, a model without a known price waits: the cap could not count it.
- A model that leaves the provider's list, or retires, is marked and kept while it is allowed. It is not offered
  again. An allowed list holds fifty.

### The runtime is told what it does not know

The configuration of the bots' runtime carries, for each allowed model that OpenClaw does not ship, its limits, efforts and
whether it reasons. The plugin declares it: adaptive thinking for a Claude, the Responses API for a GPT on a key, a
declared entry for a GPT on a plan. The models that bots already ran on are declared exactly as before.

### Pictures follow the model of the turn

The attachment list, the file a bot reads and the browser's screenshot are decided by the model that answers in that
chat. Until now they looked at the bot's own model, even when the person had chosen another. A model that reads no
pictures is not sent any, and the person is told why.

## Consequences

- A model released today can be chosen within a day, with pictures, without a release of ours. Installed runtimes need the
  new plugin, which comes with the installation.
- OpenAI's list says almost nothing, so its new models depend on the catalogue, and on the family without it. A GPT that
  belies its family would be sent pictures it refuses until the catalogue lists it.
- The question to a plan states a version of Codex, because an old one hides new models. It is read from npm, and is
  a fixed one when the catalogue is off.
- Work Zone is unchanged. Its models already come from Claude Code and Codex on each computer.
- The models that do small internal jobs (titles, the HR agent) are still chosen in code. They are not offered to anybody.
