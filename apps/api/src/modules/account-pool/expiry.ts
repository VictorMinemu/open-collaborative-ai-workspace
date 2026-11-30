import { POOL_KEEPALIVE } from "@ocw/contracts";
import { accountPoolAccounts } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { announcePoolAlert } from "./alerts";
import { setCredentialHealth } from "./health";
import { credentialExpiry } from "./store";

/**
 * The daily Claude setup-token expiry pass (07.13.1.1.1, D-07; `account_pool.daily`). A setup-token cannot be renewed,
 * so admins are told before it ends and it leaves the pool when it does. `app.expiring_pool_tokens` lists (ids only,
 * across organizations) the live `ok` tokens whose expiry (stored, else `created_at` + 365 days) is within 30 days or
 * past; each one is then decided in its own organization's transaction under its row lock:
 *   - at or past its expiry: `needs_sign_in` with reason `expired` (the health writer audits it and tells the admins);
 *   - within 7 days and not yet warned at 7: one `expires_soon` alert, `expiry_warned_days = 7`;
 *   - within 30 days and never warned: one `expires_soon` alert, `expiry_warned_days = 30`;
 *   - nothing else, so running it again the same day changes and announces nothing.
 * A new token (`updatePoolAccount`) clears the warning. Ids and reasons only; the token is never opened here.
 */

const DAY_MS = 86_400_000;
const EXPIRY_PASS_LIMIT = 1000;
const [WARN_FIRST, WARN_LAST] = [
  Math.max(...POOL_KEEPALIVE.expiryWarnDays),
  Math.min(...POOL_KEEPALIVE.expiryWarnDays),
] as const;

export interface TokenExpiryResult {
  expired: number;
  warned: number;
}

type TokenOutcome = "expired" | "warned" | "none";

export async function runTokenExpiryPass(core: Core, now = new Date()): Promise<TokenExpiryResult> {
  const due = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.expiring_pool_tokens($1, $2)",
    [EXPIRY_PASS_LIMIT, now.toISOString()],
  );
  const result: TokenExpiryResult = { expired: 0, warned: 0 };
  for (const token of due.rows) {
    try {
      const outcome = await core.db.withTenant(
        { organizationId: token.organization_id, userId: null },
        async (tx): Promise<TokenOutcome> => {
          const [row] = await tx
            .select()
            .from(accountPoolAccounts)
            .where(
              and(
                eq(accountPoolAccounts.id, token.id),
                eq(accountPoolAccounts.kind, "token"),
                isNull(accountPoolAccounts.removedAt),
              ),
            )
            .for("update");
          if (row?.credentialState !== "ok" || !row.enabled) return "none";
          const expiry = credentialExpiry(row);
          if (expiry === null) return "none";
          const left = expiry.getTime() - now.getTime();
          if (left <= 0) {
            const res = await setCredentialHealth(tx, core, row, {
              state: "needs_sign_in",
              reason: "expired",
              source: "expiry",
            });
            return res.stateChanged ? "expired" : "none";
          }
          const warnAt =
            left <= WARN_LAST * DAY_MS && row.expiryWarnedDays !== WARN_LAST
              ? WARN_LAST
              : left <= WARN_FIRST * DAY_MS && row.expiryWarnedDays === null
                ? WARN_FIRST
                : null;
          if (warnAt === null) return "none";
          await tx
            .update(accountPoolAccounts)
            .set({ expiryWarnedDays: warnAt })
            .where(eq(accountPoolAccounts.id, row.id));
          await announcePoolAlert(tx, core.realtime, {
            accountId: row.id,
            provider: row.provider,
            reason: "expires_soon",
          });
          return "warned";
        },
      );
      if (outcome === "expired") result.expired++;
      if (outcome === "warned") result.warned++;
    } catch (err) {
      core.log.warn(
        { accountId: token.id, organizationId: token.organization_id, err: { name: (err as Error)?.name } },
        "pool token expiry check failed",
      );
    }
  }
  if (result.expired + result.warned > 0) {
    core.log.info(result, "pool token expiry pass");
  }
  return result;
}
