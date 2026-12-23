# ADR-0115 · Memory growth may run on the organization's subscription account pool

**Status** Accepted

**Date** 2026-12-21

Partially supersedes [ADR-0065](0065-memory-growth.md)'s "Never substitute a plan, pooled credential or alternate
model" **for memory growth only, and only as an explicit choice the owner makes**: the organization's ChatGPT
subscription account pool becomes one more model a person may pick for their agent's reviews. Nothing is ever
substituted: an enrolled model that becomes unavailable still stops the reviews (`model_unavailable`), and a member's
own ChatGPT plan is still never used. [ADR-0114](0114-agent-chat-titles-on-the-subscription-pool.md) is the precedent
and its pool rules apply unchanged. Every other model call keeps ADR-0017 and ADR-0018.

## Context

Memory growth (ADR-0065) offers only the organization's API-key models and the local mock. An organization that runs
only on the subscription account pool (ADR-0044, 0048, 0057: admin-held `server_chatgpt` accounts) has no key, so the
Memory page says "No eligible model is set up." and nobody can enable reviews (seen on the staging install). The
subscription is already paid for; the product owner decided reviews may run on it.

## Decision

- **The choice.** While the organization has at least one live, enabled, signed-in ChatGPT pool account that serves
  utility calls (`gateway.poolUtilityAvailable`, the `utility` consumer of ADR-0114, cooling ignored so a plan limit
  never revokes consent), the growth model list carries one extra value, `GROWTH_POOL_MODEL`
  (`{ backend: "pool", provider: "openai", modelId: "chatgpt-subscription" }`, contract `GrowthModel`), shown as
  "Organization ChatGPT subscription (pool)". It names no model: the pool picks its own small one per call.
- **Consent.** The owner still picks it explicitly and enrolls; the receipt is the same `memory_growth.enrolled` audit
  with the revision and `policyId`. The policy hash covers the model list, so the pool's availability is part of it:
  losing (or gaining) the pool changes the policy and an enrolled pool choice becomes `model_unavailable`, never
  another model. Saving a pool choice must name the current `policyId`, as an organization key must. It is not
  metered: `allow_metered` is not required (and is stored false); the form states that the organization's ChatGPT
  subscription pays and that the pool picks the model.
- **Dispatch.** The same growth limits apply (`GROWTH_LIMITS`: at most 5 generations a day per person, the same
  timeouts and output byte cap). Per call, the pool model is resolved through `gateway.resolvePoolUtility` **outside
  any transaction** (its token refresh takes its own lock) and before the step's marker transaction; the only retry is
  pool-utility's single account failover before the first byte. A pool that cannot serve refuses the step
  (`model_unavailable`); nothing falls back. The plan route rejects `max_output_tokens`, so a pool review is bounded by
  the output byte cap alone. The organization-key generation counter (`consumeGeneration`) is not consumed: the
  subscription is no person's quota and no organization-key spend.
- **Usage.** The step stores the pool account that answered (after any failover) and the model the pool chose, written
  once with its measurement (`memory_growth_steps.pool_account_id`, `pool_model_id`; the step guard keeps them
  immutable afterwards). Accounting writes one `memory_review` / `skill_evaluation` record per generation with
  `backend = 'pool_chatgpt'`, that model and `pool_account_id`, charged to the enrolled owner, with no price and no
  daily counter, as a pool title is.
- **Schema.** `memory_growth_settings`, `memory_growth_steps` and `skill_growth_evaluations` accept the `pool` model
  backend; `growth_settings_consent_ck` exempts it from `allow_metered` as the mock is; `ai_usage_records` accepts
  `pool_chatgpt` growth records only with a pool account. RLS and every other check are unchanged.

## Consequences

- Organizations that run only on the pool can enable memory growth.
- Reviews spend a little of the pooled ChatGPT accounts' plans; they are visible as `pool_chatgpt` usage with the
  account id and the owner as requester.
- The pool is now used by two server-side calls (agent chat titles and memory growth) besides the Work Zone proxy and
  the bots. Any further pooled use still needs its own ADR.
