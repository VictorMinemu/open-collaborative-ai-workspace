import type { PersonalUsage, PersonalUsageQuery, UsageBudget, UsageGroup, UsageTotal } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { loadAiChatPolicy } from "../model-gateway";
import { usageToday } from "./limits";
import { budgetState } from "./usage-thresholds";

export function aggregateTotals(rows: readonly UsageTotal[]): UsageTotal {
  const sum = (k: keyof UsageTotal) => rows.reduce((value, r) => value + BigInt(r[k] ?? "0"), 0n).toString();
  const amount = (k: "costMicrosUsd" | "estimatedMicrosUsd") =>
    rows.some((r) => r[k] !== null) ? sum(k) : null;
  return {
    calls: sum("calls"),
    otherRecords: sum("otherRecords"),
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cachedInputTokens: sum("cachedInputTokens"),
    reasoningTokens: sum("reasoningTokens"),
    costMicrosUsd: amount("costMicrosUsd"),
    estimatedMicrosUsd: amount("estimatedMicrosUsd"),
    audioMs: sum("audioMs"),
  };
}

export function usageCategory(backend: UsageGroup["backend"], amount: string | null): UsageGroup["category"] {
  if (backend === "mock") return "synthetic";
  if (backend === "self_hosted") return "self_hosted";
  if (backend === "pool_chatgpt" || backend === "pool_claude" || backend === "chatgpt_plan")
    return "subscription";
  return amount === null ? "unknown" : "metered";
}
function limitInfo(
  kind: UsageBudget["kind"],
  used: number | null,
  limit: number | null,
  enabled: boolean,
): UsageBudget {
  return {
    kind,
    used: used?.toString() ?? null,
    limit: limit?.toString() ?? null,
    ...budgetState(used, limit, enabled),
  };
}
type Item = Omit<UsageGroup, "category" | "total"> & UsageTotal;
const alias = (v: string) => (/^[a-z0-9][a-z0-9_.:@+~/-]{0,199}$/iu.test(v) ? v : "unknown");

/** There is at most one linked attempt per receipt, enforced by the partial unique index.
 * No ledger ids, prompt text, conversation metadata or session keys enter this projection.
 * Durations, model calls, imprecise aggregates and quota requests have distinct units.
 */
export async function personalUsage(tx: Tx, q: PersonalUsageQuery): Promise<PersonalUsage> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound("Usage not available");
  const start = q.from + "T00:00:00.000Z",
    end = q.until + "T00:00:00.000Z";
  const data = await tx.execute<Item>(sql`
 with source as (
   select u.provider,u.backend,u.model_id as model,coalesce(a.producer,u.kind) as kind,
          coalesce(a.coverage,case when u.estimated then 'estimated' else 'historical' end) as coverage,
          u.price_ref, u.input_tokens, u.output_tokens,u.cached_input_tokens,u.reasoning_tokens,
          case when not u.estimated then u.cost_micros_usd end as measured_cost,
          case when u.estimated then u.cost_micros_usd end as estimated_cost,
          case when a.id is not null and a.coverage<>'aggregate' and u.backend<>'runtime' then 1 else 0 end as calls,0 as audio_ms
   from app.ai_usage_records u left join app.usage_attempts a on a.ledger_id=u.id
     and a.organization_id=u.organization_id and a.owner_user_id=u.requester_user_id
   where u.organization_id=${organizationId} and u.requester_user_id=${userId}
     and u.created_at>=${start}::timestamptz and u.created_at<${end}::timestamptz
   union all
   select provider,backend,model_id,producer,case when state='in_doubt' then 'in_doubt' else 'pending' end,
          null,0,0,0,0,null,null,0,0
     from app.usage_attempts where organization_id=${organizationId} and owner_user_id=${userId}
     and state in ('in_doubt','reserved','dispatched') and created_at>=${start}::timestamptz and created_at<${end}::timestamptz
   union all
   select engine,case when engine='self_hosted' then 'self_hosted' else 'org_key' end,model,'dictation','measured',
          null,0,0,0,0,null,null,0,audio_ms from app.dictation_usage_records
    where organization_id=${organizationId} and user_id=${userId}
     and created_at>=${start}::timestamptz and created_at<${end}::timestamptz
 ), classified as (
   select *, case when kind in ('work_zone','session_summary') then 'work_zone'
    when kind in ('agent_turn','agent_chat_title','digest','start_check','pulse_check','memory_review','skill_evaluation') then 'agents'
    when kind in ('meeting_minutes','meeting_brief') then 'meetings'
    when kind in ('private','dictation') then kind else 'chat' end as activity from source
 )
 select activity,provider,backend,model,price_ref as "priceRef",coverage,
        sum(calls)::text as "calls",(count(*) filter (where calls=0 and audio_ms=0))::text as "otherRecords",
        sum(input_tokens)::text as "inputTokens",sum(output_tokens)::text as "outputTokens",
        coalesce(sum(cached_input_tokens),0)::text as "cachedInputTokens",coalesce(sum(reasoning_tokens),0)::text as "reasoningTokens",
        sum(measured_cost)::text as "costMicrosUsd",sum(estimated_cost)::text as "estimatedMicrosUsd",
        sum(audio_ms)::text as "audioMs"
 from classified
 where true
  ${q.activity ? sql`and activity=${q.activity}` : sql.empty()}
  ${q.provider ? sql`and provider=${q.provider}` : sql.empty()}
  ${q.model ? sql`and model=${q.model}` : sql.empty()}
  ${q.backend ? sql`and backend=${q.backend}` : sql.empty()}
 group by activity,provider,backend,model,price_ref,coverage
 order by activity,provider,model,backend,coverage,price_ref`);
  const groups: UsageGroup[] = data.rows.map(
    ({ model, provider, activity, backend, priceRef, coverage, ...total }) => ({
      model: alias(model),
      provider: alias(provider),
      activity,
      backend,
      priceRef,
      coverage,
      total,
      category: usageCategory(backend, total.costMicrosUsd ?? total.estimatedMicrosUsd),
    }),
  );
  const policy = await loadAiChatPolicy(tx);
  const today = await usageToday(tx, userId, policy);
  const incomplete =
    await tx.execute(sql`select 1 from app.ai_usage_records where requester_user_id=${userId} and organization_id=${organizationId} and backend='org_key'
  and created_at>=${today.day + "T00:00:00Z"}::timestamptz and created_at<${today.resetsAt}::timestamptz and cost_micros_usd is null limit 1`);
  return {
    from: q.from,
    until: q.until,
    groups,
    total: aggregateTotals(groups.map((g) => g.total)),
    today: {
      day: today.day,
      resetsAt: today.resetsAt,
      limits: [
        limitInfo(
          "org_cost",
          incomplete.rows.length ? null : today.orgKey.costMicrosUsd,
          today.limits.orgKeyCostMicros,
          policy.orgKeysEnabled,
        ),
        limitInfo(
          "org_requests",
          today.orgKey.generations,
          today.limits.orgKeyGenerations,
          policy.orgKeysEnabled,
        ),
        limitInfo(
          "plan_requests",
          today.chatgptPlan.generations,
          today.limits.planGenerations,
          policy.chatgptPlanEnabled,
        ),
      ],
    },
  };
}
