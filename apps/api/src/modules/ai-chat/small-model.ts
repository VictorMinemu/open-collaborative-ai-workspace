import type { Core } from "../../core";
import {
  type ModelGateway,
  ModelUnavailableError,
  PlanTokenUnavailableError,
  type ResolvedModel,
} from "../model-gateway";
import { summaryModelFor } from "./titles";

/** The person's small model, else the organization's subscription pool. Null when there is none (ADR-0114). */
export function smallModelFor(
  core: Core,
  gateway: ModelGateway,
  p: { organizationId: string; userId: string },
  signal: AbortSignal,
): Promise<ResolvedModel | null> {
  return beforeAbort(resolve(core, gateway, p, signal), signal);
}

async function resolve(
  core: Core,
  gateway: ModelGateway,
  { organizationId, userId }: { organizationId: string; userId: string },
  signal: AbortSignal,
): Promise<ResolvedModel | null> {
  try {
    const own = await core.db.withTenant({ organizationId, userId }, async (tx) => {
      const model = await summaryModelFor(tx, gateway, userId);
      return model && gateway.resolve(tx, model.ref, userId);
    });
    if (own) return own;
  } catch (err) {
    if (!(err instanceof ModelUnavailableError || err instanceof PlanTokenUnavailableError)) throw err;
  }
  const pooled = await gateway.resolvePoolUtility(organizationId, { signal });
  return pooled.ok ? pooled.resolved : null;
}

/** A resolver that does not watch the signal must not hold its caller either. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    signal.addEventListener("abort", () => fail(signal.reason), { once: true });
    work.then(done, fail);
  });
}

/** One strict JSON answer, with at most the one code fence models like to add around it. Null when it is not one. */
export function strictAnswer(text: string): unknown {
  const body = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/u.exec(text)?.[1] ?? text;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
