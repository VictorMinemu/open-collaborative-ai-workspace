---
quick_id: 261230-mdl
mode: quick
date: 2026-12-30
adr: 0187
---

# New models appear by themselves and work, images first

When Anthropic or OpenAI release a model, it must show up in the bots' picker the same day without a release, run on
the first try, and read images. Nobody's model or spending changes by itself.

## Findings (checked, not assumed)

1. Anthropic's `GET /v1/models` declares what each model reads, its limits, its efforts and its life cycle. OpenAI's
   declares only an id and a date. OpenRouter's public list declares modalities, limits and prices for both. The Codex
   backend's list declares them for ChatGPT plans.
2. In the pinned OpenClaw 2026.9.7, an id it does not ship fails or runs badly: a new Claude on a key is sent
   `thinking: disabled`, which the newest models refuse; a new GPT on a key goes through Chat Completions, which refuses
   tools with the newest models; a new GPT on a ChatGPT plan answers "Unknown model". All three work when the cell
   declares the model (canonical id with adaptive thinking; the Responses API; a declared provider entry).
3. The image rule lived in five regular expressions with versions in them (bots, AI chats by key, AI chats by plan).
4. A model without a price is not counted by the AI chats' daily cost cap.

## Tasks

1. **contracts**: `model-catalog.ts`: what a model declares (`ModelFacts`), one rule (`modelCapabilities`: declared,
   else family without versions, else closed), what may be offered to a bot, labels for ids nobody listed. Static lists
   and prices brought up to date (the start of an offline install).
2. **db**: `app.provider_model_lists` (one row per organization and provider), RLS, `app.due_model_checks`.
3. **api**: `model-gateway/discovery` (parsers, the merge, the check), a daily job, "Check now", the switch, and every
   reader of a model's capabilities on the one rule.
4. **cell**: the facts of a model OpenClaw does not ship go in the snapshot; the plugin declares it, and lists the
   ChatGPT plan's models on request.
5. **web**: Settings › Models lists what the provider has, what is new, what is being withdrawn, and the last check.
6. **fake-model**: invented future models; end-to-end tests with an image by key and by plan.

## Verify

Focused tests of each task, the closed lists (migration order, upgrade, routes, cell routes), typecheck and lint of what
was touched, the container smoke for the cell. No CI, no `pnpm verify`.
