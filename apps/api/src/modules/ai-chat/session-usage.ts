import type { UsageGroup, WorkSessionUsage } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { usageCategory } from "./personal-usage";

type Cost = NonNullable<WorkSessionUsage["yourCost"]>;
type Group = {
  inputTokens: string;
  outputTokens: string;
  cachedInputTokens: string;
  reasoningTokens: string;
  backend: UsageGroup["backend"] | null;
  coverage: UsageGroup["coverage"] | null;
  estimated: boolean | null;
  amount: string | null;
};

function safe(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Preserve a measured zero. An out-of-range bucket cannot invalidate the other bucket. */
function amount(groups: Group[], estimated: boolean, coverage: Set<Cost["coverage"][number]>) {
  let total: bigint | null = null;
  for (const row of groups) {
    if (row.estimated === estimated && row.amount !== null) total = (total ?? 0n) + BigInt(row.amount);
  }
  if (total === null) return null;
  const value = Number(total);
  if (safe(value)) return value;
  coverage.add("unavailable");
  return null;
}

// "recorded" describes visible receipts only. Never infer a different payer's
// attempts, estimation or billing coverage from their session token contribution.
function completeness(rows: Group[]): WorkSessionUsage["completeness"] {
  if (!rows.length) return "empty";
  if (rows.some((r) => r.coverage === "pending")) return "pending";
  if (rows.every((r) => r.coverage === "unavailable" || r.coverage === "in_doubt")) return "unavailable";
  if (rows.some((r) => r.estimated || r.coverage === "unavailable" || r.coverage === "in_doubt"))
    return "partial";
  if (rows.some((r) => r.coverage === "aggregate" || r.coverage === "historical")) return "aggregate";
  return "recorded";
}

/** The caller has decided work_session.read in this transaction. Ledger identity,
 * never the transcript, determines token totals. The attempt policy and the explicit
 * payer filter both apply before aggregating money or billing coverage.
 */
export async function sessionUsage(tx: Tx, sessionId: string): Promise<WorkSessionUsage | undefined> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound("Usage not available");
  const { rows } = await tx.execute<Group>(sql`
    with linked as (
      select id,kind,requester_user_id,subject_id from app.ai_usage_records
       where organization_id=${organizationId} and work_session_id=${sessionId}
         and kind in ('work_zone','invocation')
    ), issued as (
      -- Use the server's exact grant and original author. A new owner or model is irrelevant.
      select distinct execution_grant->>'id' as grant_id from app.work_prompts
       where organization_id=${organizationId} and work_session_id=${sessionId}
         and author_user_id=${userId}
         and execution_grant->>'organizationId'=organization_id::text
         and execution_grant->>'sessionId'=work_session_id::text
         and execution_grant->>'promptId'=id::text
         and execution_grant->>'payerId'=author_user_id::text
    ), first_receipts as (
      -- A proxy request has its own execution key. Its settled first receipt
      -- can still prove the prior grant after a replacement on the same prompt.
      select a.execution_key,a.grant_id from linked l
        join app.usage_attempts a on a.organization_id=${organizationId} and a.owner_user_id=${userId}
         and a.ledger_id=l.id and a.owner_user_id=l.requester_user_id
         and a.producer='work_zone' and a.state='settled' and a.execution_key=l.subject_id
       where l.kind='work_zone'
    ), candidates as (
      select a.ledger_id,a.state,case when f.grant_id is not null then f.grant_id=a.grant_id
                                   else i.grant_id is not null end as trusted
        from app.usage_attempts a
        left join issued i on i.grant_id=a.grant_id::text
        left join first_receipts f on f.execution_key=a.execution_key
        left join app.ai_usage_records old on old.id=a.ledger_id and old.organization_id=a.organization_id
          and old.requester_user_id=a.owner_user_id
       where a.organization_id=${organizationId} and a.owner_user_id=${userId}
         and a.producer='work_zone' and (i.grant_id is not null or f.grant_id is not null)
         and (a.state in ('reserved','dispatched','in_doubt')
              or (a.state='settled' and a.ordinal>1 and old.kind='invocation'
                  and old.subject_id=a.id and old.work_session_id is null))
    ), receipt_ids as (
      select id from linked
      union
      select ledger_id from candidates where trusted and state='settled'
    ), receipts as (
      select u.input_tokens,u.output_tokens,u.cached_input_tokens,u.reasoning_tokens,
             case when u.requester_user_id=${userId} then u.backend end as backend,
             case when u.requester_user_id=${userId}
                  then coalesce(a.coverage,case when u.estimated then 'estimated' else 'historical' end) end as coverage,
             case when u.requester_user_id=${userId} then u.estimated end as estimated,
             case when u.requester_user_id=${userId} then u.cost_micros_usd end as amount
        from receipt_ids r join app.ai_usage_records u on u.id=r.id and u.organization_id=${organizationId}
        left join app.usage_attempts a on a.organization_id=u.organization_id and a.owner_user_id=${userId}
          and a.owner_user_id=u.requester_user_id and a.ledger_id=u.id
          and a.producer='work_zone' and a.state='settled'
       where u.kind='work_zone' or u.requester_user_id<>${userId} or u.subject_id=a.id
      union all
      select 0,0,null,null,null,
             case when not trusted then 'unavailable' when state='in_doubt' then 'in_doubt' else 'pending' end,
             null,null
        from candidates where state<>'settled' or not trusted
    )
    select sum(input_tokens)::text as "inputTokens",sum(output_tokens)::text as "outputTokens",
           coalesce(sum(cached_input_tokens),0)::text as "cachedInputTokens",
           coalesce(sum(reasoning_tokens),0)::text as "reasoningTokens",
           backend,coverage,estimated,sum(amount)::text as amount
      from receipts group by backend,coverage,estimated,(amount is null)`);
  const coverage = new Set<Cost["coverage"][number]>();
  for (const row of rows) {
    if (!row.coverage) continue;
    coverage.add(row.coverage);
    if (!row.backend) continue;
    const category = usageCategory(row.backend, row.amount);
    if (category !== "metered") coverage.add(category);
  }
  const sum = (key: "inputTokens" | "outputTokens" | "cachedInputTokens" | "reasoningTokens") =>
    Number(rows.reduce((total, row) => total + BigInt(row[key]), 0n));
  const tokens = {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cachedInputTokens: sum("cachedInputTokens"),
    reasoningTokens: sum("reasoningTokens"),
  };
  // The header adds input and output. Omit the optional projection if even that
  // addition would round, while keeping the authorized session readable.
  if (!Object.values(tokens).every(safe) || !safe(tokens.inputTokens + tokens.outputTokens)) return undefined;
  return {
    ...tokens,
    completeness: completeness(rows),
    yourCost: coverage.size
      ? {
          costMicrosUsd: amount(rows, false, coverage),
          estimatedMicrosUsd: amount(rows, true, coverage),
          coverage: [...coverage].sort(),
        }
      : null,
  };
}
