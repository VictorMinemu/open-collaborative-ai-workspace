# ADR-0114 · Agent chat titles fall back to the organization's subscription account pool

**Status** Accepted

**Date** 2026-12-21

Partially supersedes [ADR-0017](0017-sign-in-with-chatgpt-per-member.md)'s "tokens sealed per member, never pooled" and the last
consequence of [ADR-0113](0113-agent-chats-named-by-the-first-message.md) ("the subscription account pool (ADR-0044)
is still never used for titles"), **for one server-side utility call only: the title and emoji of a person's chat with
their personal agent**. AI chat answers, AI chat titles, digests, summaries and every other model call keep ADR-0017
and ADR-0018 unchanged.

## Context

ADR-0113 names an agent chat from the person's first message on the owner's own model: an organization key, else the
owner's ChatGPT plan. An organization that runs only on the subscription account pool (ADR-0044, 0048, 0057: admin-held
`server_chatgpt` accounts for the Work Zone proxy and the bots) has neither, so every chat kept the default emoji and
the raw first message as its title (verified on the staging database). The product rule is a title and an emoji for
every chat, on a cheap basic model.

## Decision

- The titler's model order is: the owner's model as before (organization key, else the owner's connected and usable
  ChatGPT plan) → **the organization's subscription pool** → the unchanged fallback (heuristic title, origin emoji).
  The pool is used only when the owner has no usable model at all (`summaryModelFor` finds none, or resolving it
  fails with `ModelUnavailableError` / `PlanTokenUnavailableError`); a call that fails on the owner's own model is not
  retried on the pool.
- Only model-gateway builds the model (`gateway.resolvePoolUtility`, `model-gateway/pool-utility.ts`):
  - the account is a server-held ChatGPT account chosen by the pool's own strategy (`selectAccount` with the new pool
    consumer `utility`, which only a live, enabled, signed-in `server_chatgpt` account serves; cooling accounts are
    skipped; RLS keeps every other organization's pool out);
  - its access token comes only from `serverChatgptAccessToken` (the server is the only holder and refresher), is
    used for this one call, and is never logged, stored or returned;
  - the model is the cheapest the account's catalog lists: the policy's ChatGPT title model, else a `luna`, `mini` or
    `nano` slug (the one preference shared with ADR-0113, `smallPlanSlug`), else the first listed one; the catalog is
    cached per account for an hour;
  - every request goes to the model proxy's fixed OpenAI host through `lib/egress.ts`.
- A plan limit or a dead sign-in is classified by the model proxy's own `classifyUpstream` and recorded with the pool's
  own `markLimited` / `markNeedsSignIn`, as the proxy does, audited as the system (`account_pool.limited`, no device).
  The same request then goes **once** to the pool's next account: the first account and at most one failover per
  title. The proxy's dead-credential probe (review WR-05) is not needed here: the request is built by the server, not
  a device.
- Usage: one `agent_chat_title` record per title, ids and tokens only, `backend = 'pool_chatgpt'`, the account that
  answered in `pool_account_id`, the owner as `requester_user_id` (the actor). The organization's subscription pays:
  no price and no per-person plan or organization-key quota is counted.
- Never blocking: the titler still runs after the owner's post commits, outside any transaction, under
  `OCW_AI_TITLE_TIMEOUT_MS`. No pool account, a failed or timed-out call, or an answer that is no title keeps
  ADR-0113's outcome (heuristic title and emoji, `auto`); a competing run keeps the chat `pending`. The log carries the
  owner-side code and the pool's code (`no_pool_account`, `pool_exhausted`, `pool_credential_transient`,
  `pool_catalog_unavailable`, `pool_no_model`) and ids only.

## Consequences

- Organizations that run only on the pool get titles and emoji for every agent chat.
- A title spends a little of a pooled ChatGPT account's plan; it is visible as `pool_chatgpt` usage with the account
  id. There is no switch to turn this off yet; one would be a policy field, not a feature flag.
- The pool is now used by a server-side call as well as by the Work Zone proxy and the bots. Any further pooled use
  needs its own ADR.
