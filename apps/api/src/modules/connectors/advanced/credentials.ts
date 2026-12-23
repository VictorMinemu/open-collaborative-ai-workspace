import type { ADVANCED_CALL_REFUSALS } from "@ocw/contracts";
import type { Core } from "../../../core";
import type { AccessToken } from "../credentials";
import { connectionProviderFor, markNeedsKey, providerState } from "../providers/registry";
import type { ProviderAccountRef } from "../providers/types";
import { ConnectionProviderError } from "../providers/types";

type Reason = keyof typeof ADVANCED_CALL_REFUSALS;
export class AdvancedRefusal extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}

/** Only an explicit short rate limit is safe to retry. Ambiguous network failures may follow a write. */
export async function handleProviderError(error: unknown, waited: boolean, mark: () => Promise<void>) {
  if (error instanceof ConnectionProviderError) {
    if (error.code === "invalid_key") {
      await mark();
      throw new AdvancedRefusal("advanced_needs_key");
    }
    if (error.code === "plan_limit") throw new AdvancedRefusal("advanced_plan_limit");
    if (error.code === "rate_limited") {
      const seconds = error.retryAfterSeconds ?? 1;
      if (waited || seconds > 2) throw new AdvancedRefusal("advanced_busy");
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      return;
    }
  }
  throw new AdvancedRefusal("advanced_unreachable");
}

export async function providerToken(
  core: Core,
  ctx: { organizationId: string; userId: string | null },
  ref: ProviderAccountRef,
  refresh: boolean,
): Promise<AccessToken> {
  const state = await core.db.withTenant(ctx, (tx) => providerState(tx, core));
  const provider = connectionProviderFor(core);
  if (state === "needs_key") throw new AdvancedRefusal("advanced_needs_key");
  if (!provider || state !== "on") throw new AdvancedRefusal("advanced_off");
  const actor = { organizationId: ctx.organizationId, ...(ctx.userId ? { userId: ctx.userId } : {}) };
  for (let attempt = 0; ; attempt++) {
    const started = new Date();
    try {
      const { target, auth } = await provider.mcpEndpoint(actor, ref, { refresh });
      return {
        ok: true,
        target,
        url: target.url,
        headerName: auth.headerName,
        headerValue: auth.headerValue,
        secretParts: [auth.headerValue, target.url],
      };
    } catch (error) {
      await handleProviderError(error, attempt > 0, () => markNeedsKey(core, actor, started));
    }
  }
}
