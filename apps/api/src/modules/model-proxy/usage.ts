import { randomUUID } from "node:crypto";
import { type AttemptKey, InvocationEvidence, type ModelProxyProvider } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { doubtAttempt, rejectAttempt, reserveProxyAttempt, settleProxyAttempt } from "../ai-chat";
import type { ProxyAuthDeps, ProxyCaller } from "./auth";
import type { ForwardUsage } from "./forward";
import type { ProxyUsage } from "./sse-usage";

function counters(u: ProxyUsage | null): InvocationEvidence {
  if (!u || (!u.inputTokens && !u.outputTokens)) return { coverage: "unavailable" };
  const parsed = InvocationEvidence.safeParse({
    coverage: u.complete ? "measured" : "partial",
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cachedInputTokens: u.cachedInputTokens,
    reasoningTokens: u.reasoningTokens,
  });
  return parsed.data ?? { coverage: "unavailable" };
}

/** The only billing observer of a generating proxy route. Re-check the actual account,
 * grant, owner, payer and selected model before each upstream call, including failover.
 * Never inspect the request body, auth header, tools or provider response text.
 */
export function proxyUsageSink(
  deps: ProxyAuthDeps,
  caller: ProxyCaller,
  provider: ModelProxyProvider,
): ForwardUsage | undefined {
  const session = caller.session;
  if (!session) return;
  const requestId = randomUUID();
  const organizationId = caller.claims.org;
  const { core } = deps;
  const asPayer = <T>(fn: (tx: Tx) => Promise<T>) =>
    core.db.withTenant({ organizationId, userId: session.requesterUserId }, fn);
  let ordinal = 0;
  let key: AttemptKey | undefined;
  let turn: NonNullable<ProxyCaller["session"]>["execution"];
  return {
    sessionId: session.sessionId,
    async begin(accountId) {
      const g = session.execution;
      if (!g || key) return false;
      key = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const live = await deps.sessions.resolve(tx, caller.claims, true);
        if (
          "refused" in live ||
          !live.execution ||
          !live.usable ||
          live.poolAccountId !== accountId ||
          live.execution.id !== g.id ||
          live.execution.model !== g.model ||
          live.requesterUserId !== g.payerId ||
          live.createdBy !== session.createdBy
        )
          return;
        turn = live.execution;
        if (turn.paused && turn.promptId) await deps.sessions.resumed(tx, turn.promptId, "asked");
        return reserveProxyAttempt(tx, g.payerId, {
          producer: "work_zone",
          executionKey: requestId,
          ordinal: ++ordinal,
          requestKey: randomUUID(),
          grantId: g.id,
          model: {
            backend: provider === "openai" ? "pool_chatgpt" : "pool_claude",
            provider,
            modelId: g.model,
          },
        });
      });
      return !!key;
    },
    async refused(status) {
      const a = key;
      key = undefined;
      if (!a) return;
      // Only affirmative pre-generation HTTP refusals release the reservation. A lost
      // connection or unknown upstream failure remains a separately visible uncertainty.
      await asPayer((tx) =>
        status && [400, 401, 403, 404, 413, 422, 429].includes(status)
          ? rejectAttempt(tx, a)
          : doubtAttempt(tx, a),
      );
    },
    async record(usage, accountId) {
      const a = key;
      if (!a) return;
      return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        if (usage && turn?.paused && turn.promptId)
          await deps.sessions.resumed(tx, turn.promptId, "answered");
        return settleProxyAttempt(tx, session.requesterUserId, a, counters(usage), {
          usageEvents: core.realtime,
          workSessionId: session.sessionId,
          poolAccountId: accountId,
          providerModelId: usage?.model,
        });
      });
    },
  };
}
