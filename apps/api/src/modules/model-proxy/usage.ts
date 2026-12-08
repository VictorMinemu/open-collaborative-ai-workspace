import { randomUUID } from "node:crypto";
import type { ModelProxyProvider } from "@ocw/contracts";
import { aiUsageRecords } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { ProxyCaller } from "./auth";
import type { ForwardUsage } from "./forward";
import type { ProxyUsage } from "./sse-usage";

/** The `ai_usage_records.backend` of a proxied generation: the pool it ran on (recorded, not billed). */
const BACKEND: Readonly<Record<ModelProxyProvider, "pool_claude" | "pool_chatgpt">> = {
  anthropic: "pool_claude",
  openai: "pool_chatgpt",
};

/** A model id the stream did not name (the row needs one; the request body is never read for it). */
const UNKNOWN_MODEL = "unknown";

export interface ProxyUsageInput {
  organizationId: string;
  sessionId: string;
  /** The pool account the upstream request ran on. */
  accountId: string;
  provider: ModelProxyProvider;
  /** One server-minted id per upstream request: the row's `subject_id` (a retry of the write adds nothing). */
  requestId: string;
  usage: ProxyUsage | null;
  /** The person the request was done for (`ModelProxySessionPort.requesterOf`, read when it arrived). */
  requester: string;
}

/**
 * One `ai_usage_records` row of kind `work_zone` per upstream generation of a proxied Work Zone session (07.18.1, D-10;
 * ADR-0018's rule, ADR-0057): the session, the pool account, the requester, the model id and the counts the stream
 * reported; `estimated` when the stream ended before the provider said it finished (a cut stream). Ids, enums and
 * integers only: never a prompt, an output, a tool argument or a header. Written in its own short tenant transaction
 * after the stream ended (no transaction is ever held across a stream), idempotent on `(subject_id, kind)`. No cost and
 * no daily counter: a pool account is a subscription the organization already pays for. No row when the answer
 * reported no usage. Resolves true when a row was written.
 */
export async function recordProxyUsage(core: Pick<Core, "db">, input: ProxyUsageInput): Promise<boolean> {
  const u = input.usage;
  if (!u || (u.inputTokens === 0 && u.outputTokens === 0)) return false;
  const written = await core.db.withTenant({ organizationId: input.organizationId, userId: null }, (tx) =>
    tx
      .insert(aiUsageRecords)
      .values({
        organizationId: input.organizationId,
        generationId: null,
        kind: "work_zone",
        requesterUserId: input.requester,
        conversationId: null,
        messageId: null,
        subjectId: input.requestId,
        workSessionId: input.sessionId,
        poolAccountId: input.accountId,
        backend: BACKEND[input.provider],
        provider: input.provider,
        modelId: u.model ?? UNKNOWN_MODEL,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedInputTokens: u.cachedInputTokens,
        reasoningTokens: u.reasoningTokens,
        estimated: !u.complete,
        costMicrosUsd: null,
        priceRef: null,
      })
      .onConflictDoNothing({
        target: [aiUsageRecords.subjectId, aiUsageRecords.kind],
        where: sql`subject_id is not null`,
      })
      .returning({ id: aiUsageRecords.id }),
  );
  return written.length > 0;
}

/**
 * The usage sink of one generation request (`POST /v1/messages`, `POST /v1/responses`) on a session credential: a new
 * subject id for this request, the requester read when it arrived, and the account that answered (named by the forward
 * at the end: after a failover, the last account, D-10). None for a catalog credential (it never generates).
 */
export function proxyUsageSink(
  core: Pick<Core, "db">,
  caller: ProxyCaller,
  provider: ModelProxyProvider,
): ForwardUsage | undefined {
  const session = caller.session;
  if (!session) return undefined;
  const requestId = randomUUID();
  return {
    sessionId: session.sessionId,
    record: (usage, accountId) =>
      recordProxyUsage(core, {
        organizationId: caller.claims.org,
        sessionId: session.sessionId,
        accountId,
        provider,
        requestId,
        usage,
        requester: session.requesterUserId,
      }),
  };
}
