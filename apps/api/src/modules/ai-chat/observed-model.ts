import { type AttemptKey, InvocationEvidence } from "@ocw/contracts";
import { aiUsageRecords, type Tx } from "@ocw/db";
import { APICallError, wrapLanguageModel } from "ai";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import type { ResolvedModel } from "../model-gateway";
import {
  type AttemptLinks,
  type AttemptProducer,
  dispatchAttempt,
  doubtAttempt,
  prepareAttempt,
  settleAttempt,
} from "./usage-attempts";

export type InvocationBilling = {
  core: Pick<Core, "db" | "notices">;
  organizationId: string;
  userId: string;
  producer: Exclude<AttemptProducer, "agent_turn" | "work_zone">;
  executionKey: string;
  grantId?: string;
  admission?: Date;
  first?: AttemptKey;
  /** Preserve the ordinary chat's bounded, explicitly estimated first-call fallback only.
   * Never applied to private inference, a transport timeout, later tool steps or SDK totals. */
  firstEstimate?: () => InvocationEvidence;
  links?: AttemptLinks;
  /** Re-enter the owner in this transaction before each actual provider dispatch. */
  authorize?: (tx: Tx) => Promise<void>;
};
type Detail = {
  inputTokens: { total?: number | undefined; cacheRead?: number | undefined };
  outputTokens: { total?: number | undefined; reasoning?: number | undefined };
};
function evidence(u: Detail, partial: boolean): InvocationEvidence {
  const parsed = InvocationEvidence.safeParse({
    coverage: partial ? "partial" : "measured",
    inputTokens: u.inputTokens.total,
    outputTokens: u.outputTokens.total,
    cachedInputTokens: u.inputTokens.cacheRead,
    reasoningTokens: u.outputTokens.reasoning,
  });
  return parsed.success ? parsed.data : { coverage: "unavailable" };
}

/**
 * SDK retries and tool continuations both invoke the provider's doStream again. A chunk,
 * an SDK finish event or a second observer of that chunk does not. Only this middleware
 * has provider-level counts. It never forwards prompts, deltas, provider metadata or errors
 * to the ledger. Never hold a database transaction across a network read.
 */
export function observedModel(resolved: ResolvedModel, billing: InvocationBilling) {
  if (typeof resolved.model === "string") throw new Error("model gateway returned a string model id");
  const { core, userId, organizationId, executionKey, producer } = billing;
  const asOwner = <T>(fn: (tx: Tx) => Promise<T>) => core.db.withTenant({ organizationId, userId }, fn);
  let ordinal = 0;
  const claim = async (signal: AbortSignal | undefined) => {
    const index = ++ordinal;
    if (
      (producer === "private" || producer === "meeting_minutes" || producer === "meeting_brief") &&
      (index !== 1 || !billing.first)
    )
      throw conflict("Transient call already dispatched");
    signal?.throwIfAborted();
    return asOwner(async (tx) => {
      await billing.authorize?.(tx);
      if (
        index === 1 &&
        (producer === "digest" || producer === "session_summary" || producer === "agent_chat_title")
      ) {
        // Preserve recovery after upgrading a completed legacy job.
        const [billed] = await tx
          .select({ id: aiUsageRecords.id })
          .from(aiUsageRecords)
          .where(and(eq(aiUsageRecords.kind, producer), eq(aiUsageRecords.subjectId, executionKey)))
          .limit(1);
        if (billed) throw conflict("This call has already run", "already_dispatched");
      }
      const key =
        index === 1 && billing.first
          ? billing.first
          : await prepareAttempt(tx, {
              producer,
              executionKey,
              ordinal: index,
              grantId: billing.grantId ?? executionKey,
              // ADR-0114: a pool model is recorded as the organization's subscription, never a person's plan.
              model: resolved.pool
                ? {
                    backend: resolved.pool.backend,
                    provider: resolved.ref.provider,
                    modelId: resolved.ref.modelId,
                  }
                : resolved.ref,
              at: billing.admission,
            });
      signal?.throwIfAborted();
      if (!(await dispatchAttempt(tx, key)))
        throw conflict("This call has already run", "already_dispatched");
      return key;
    });
  };
  return wrapLanguageModel({
    model: resolved.model,
    middleware: {
      async wrapStream({ doStream, params }) {
        const signal = params.abortSignal;
        const key = await claim(signal);
        let generated = false;
        let closed: Promise<void> | undefined;
        const close = (value?: InvocationEvidence) => {
          closed ??= asOwner(async (tx) => {
            const cut =
              !value && ordinal === 1 && generated && signal?.aborted ? billing.firstEstimate?.() : undefined;
            if (value || generated)
              await settleAttempt(tx, key, value ?? cut ?? { coverage: "unavailable" }, {
                ...billing.links,
                ...(resolved.pool ? { poolAccountId: resolved.pool.accountId() } : {}),
                notices: core.notices,
              });
            else await doubtAttempt(tx, key);
          });
          return closed;
        };
        try {
          const result = await doStream();
          const reader = result.stream.getReader();
          const stream: typeof result.stream = new ReadableStream({
            async pull(controller) {
              try {
                const part = await reader.read();
                if (part.done) {
                  await close();
                  controller.close();
                  return;
                }
                const item = part.value;
                if (
                  item.type === "text-delta" ||
                  item.type === "reasoning-delta" ||
                  item.type === "tool-call" ||
                  item.type === "tool-input-delta"
                )
                  generated = true;
                if (item.type === "finish") {
                  const reason = item.finishReason.unified;
                  await close(
                    evidence(
                      item.usage,
                      reason === "error" || reason === "length" || signal?.aborted === true,
                    ),
                  );
                }
                controller.enqueue(item);
              } catch (error) {
                await close();
                controller.error(error);
              }
            },
            async cancel() {
              try {
                await reader.cancel();
              } finally {
                await close();
              }
            },
          });
          return { ...result, stream };
        } catch (error) {
          // A provider's explicit HTTP error and a lost connection have different evidence.
          // Keep the existing first answer estimate on an explicit failure. An ambiguous result
          // always remains in doubt and cannot cause an automatic second settlement.
          const rejected =
            ordinal === 1 &&
            APICallError.isInstance(error) &&
            error.statusCode !== undefined &&
            error.statusCode >= 400;
          await close(rejected ? billing.firstEstimate?.() : undefined);
          throw error;
        }
      },
    },
  });
}
