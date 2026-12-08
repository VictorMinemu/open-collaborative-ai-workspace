import { accountPoolAccounts, type TenantCtx, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import {
  discover,
  freshBundle,
  ModelUnavailableError,
  PLAN_SCOPE,
  type PlanCredentialStore,
  PlanTokenUnavailableError,
  refreshPlanTokenSerialized,
  revokeTokens,
  TokenBundle,
} from "../model-gateway";
import { recordTransientFailure } from "./health";
import { markNeedsSignIn } from "./limits";
import type { PoolAccountRow } from "./store";
import { openPoolChatgptBundle, poolTokenAad, sealPoolChatgptBundle, wipePoolChatgptBundle } from "./tokens";

/**
 * The organization's server-held ChatGPT accounts (07.18.1, D-03, D-08, ADR-0055). The server is the ONLY holder and
 * refresher of a `server_chatgpt` account's Sign in with ChatGPT token bundle: Codex on every device reaches it only
 * through the model proxy, which asks `serverChatgptAccessToken` for the access token. The refresh is the members' own
 * serialized refresher (`refreshPlanTokenSerialized`: Redis `SET NX` + row lock, one refresher across instances), run
 * with `poolCredentialStore`, never a copy, so two callers near expiry cause one refresh and never
 * `refresh_token_reused`. A dead grant takes the account out of rotation (`needs_sign_in`, reason `refresh_failed`),
 * wipes the tokens from its sealed secret, is audited `account_pool.limited` and announced to admins. No function here logs, returns to a
 * client or audits a token: logs carry account ids and codes only.
 */

/** Why a pool account's access token cannot be had now. */
export type PoolCredentialUnavailableReason =
  /** No live `server_chatgpt` account with this id in this organization (RLS: another organization's is not there). */
  | "not_found"
  /** The account needs a new sign-in (a dead grant, or an admin has not connected it again yet). */
  | "needs_sign_in"
  /** The issuer could not be reached or answered an outage; nothing changed, try again later. */
  | "transient";

export class PoolCredentialUnavailableError extends Error {
  constructor(
    readonly reason: PoolCredentialUnavailableReason,
    /** The issuer's code for a transient failure (never a token). */
    readonly code: string | null = null,
  ) {
    super(`pool credential unavailable: ${reason}`);
    this.name = "PoolCredentialUnavailableError";
  }
}

/** The cross-instance refresh lock of one server-held ChatGPT account. */
export const poolRefreshLockKey = (accountId: string) => `ocw:account-pool:siwc-refresh:${accountId}`;

const usableRow = (row: PoolAccountRow) =>
  row.kind === "server_chatgpt" &&
  row.removedAt === null &&
  row.credentialState === "ok" &&
  row.secretId !== null;

/**
 * `server_chatgpt` rows of `app.account_pool_accounts` (AAD `poolTokenAad(org, accountId)`). The "last refreshed"
 * marker is `last_refresh_at` (else `created_at`), as `app.due_server_chatgpt_accounts` reads it, so a keep-alive's
 * forced refresh is skipped once anyone else refreshed.
 */
export const poolCredentialStore: PlanCredentialStore<PoolAccountRow> = {
  provider: "chatgpt_pool",
  lockKey: poolRefreshLockKey,
  tenant: (ref) => ({ organizationId: ref.organizationId, userId: null }),
  async lock(tx, accountId) {
    const [row] = await tx
      .select()
      .from(accountPoolAccounts)
      .where(
        and(
          eq(accountPoolAccounts.id, accountId),
          eq(accountPoolAccounts.kind, "server_chatgpt"),
          isNull(accountPoolAccounts.removedAt),
        ),
      )
      .for("update");
    return row ?? null;
  },
  usable: usableRow,
  secretIdOf: (row) => row.secretId,
  aad: (ref) => poolTokenAad(ref.organizationId, ref.credentialId),
  updatedAtOf: (row) => row.lastRefreshAt ?? row.createdAt,
  accessExpiresAtOf: (row) => row.credentialExpiresAt,
  async storeRotated(tx, core, row, _ref, next, scopes) {
    const secretId = await sealPoolChatgptBundle(tx, core.secrets, row.id, JSON.stringify(next));
    const now = new Date().toISOString();
    await tx
      .update(accountPoolAccounts)
      .set({
        secretId,
        credentialExpiresAt: next.expiresAt,
        lastRefreshAt: now,
        refreshFailures: 0,
        updatedAt: now,
      })
      .where(eq(accountPoolAccounts.id, row.id));
    if (row.secretId) await core.secrets.remove(tx, row.secretId);
    // Review pool WR-03: the refresh came back without plan usage (the sign-in refuses such an account). The rotated
    // bundle stays sealed (the grant is live; Connect again replaces and revokes it), but the account leaves the
    // rotation like a dead grant: `needs_sign_in` (`plan_usage_disabled`), audited, admins alerted.
    if (scopes && !scopes.includes(PLAN_SCOPE)) {
      await markNeedsSignIn(tx, core, {
        account: row,
        now: new Date(),
        deviceId: null,
        sessionId: null,
        credentialReason: "plan_usage_disabled",
      });
      core.log.warn(
        { accountId: row.id, code: "plan_usage_disabled" },
        "chatgpt pool account lost plan usage",
      );
    }
  },
  async markDead(tx, core, row, code) {
    // The row keeps its secret id (a live `server_chatgpt` row always has one: `account_pool_accounts_shape_ck`), but
    // the sealed value no longer holds any token: Connect again seals a new bundle and deletes this secret.
    if (row.secretId) await wipePoolChatgptBundle(tx, core.secrets, row);
    await markNeedsSignIn(tx, core, {
      account: row,
      now: new Date(),
      deviceId: null,
      sessionId: null,
      credentialReason: "refresh_failed",
    });
    core.log.warn({ accountId: row.id, code }, "chatgpt pool account needs a new sign-in: its grant is dead");
  },
  async markUnreadable(tx, core, row) {
    // Review pool WR-04: a sealed bundle that does not open or parse can never serve; out of rotation, admins told.
    // Nothing to wipe: whatever the secret holds is not readable as a token bundle.
    const res = await markNeedsSignIn(tx, core, {
      account: row,
      now: new Date(),
      deviceId: null,
      sessionId: null,
      credentialReason: "refresh_failed",
    });
    if (res.changed) {
      core.log.warn(
        { accountId: row.id, code: "bundle_unreadable" },
        "chatgpt pool account needs a new sign-in: its sealed bundle is unreadable",
      );
    }
  },
};

/** Maps the shared refresher's errors to the pool's own. */
function poolError(err: unknown): unknown {
  if (err instanceof ModelUnavailableError)
    return new PoolCredentialUnavailableError(err.reason === "not_connected" ? "not_found" : "needs_sign_in");
  if (err instanceof PlanTokenUnavailableError)
    return new PoolCredentialUnavailableError("transient", err.code);
  return err;
}

export interface PoolAccountTarget {
  organizationId: string;
  accountId: string;
}

/**
 * The server-held ChatGPT account's current access token, refreshed first when it expires within 5 minutes (the
 * shared serialized refresh). Never inside a caller's transaction: it opens its own short tenant transactions, so the
 * proxy never holds one across the network call. Throws `PoolCredentialUnavailableError` (`not_found`,
 * `needs_sign_in`, `transient`). Never log or return the result to a client.
 */
export async function serverChatgptAccessToken(core: Core, target: PoolAccountTarget): Promise<string> {
  const { organizationId, accountId } = target;
  const read = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [row] = await tx
      .select()
      .from(accountPoolAccounts)
      .where(
        and(
          eq(accountPoolAccounts.id, accountId),
          eq(accountPoolAccounts.kind, "server_chatgpt"),
          isNull(accountPoolAccounts.removedAt),
        ),
      );
    if (!row) return { kind: "not_found" as const };
    if (!usableRow(row)) return { kind: "needs_sign_in" as const };
    const raw = await openPoolChatgptBundle(tx, core.secrets, row);
    const parsed = raw === null ? null : TokenBundle.safeParse(parseJson(raw));
    if (parsed?.success && freshBundle(parsed.data))
      return { kind: "token" as const, token: parsed.data.accessToken };
    return { kind: "refresh" as const };
  });
  if (read.kind === "token") return read.token;
  if (read.kind !== "refresh") throw new PoolCredentialUnavailableError(read.kind);
  // An unreadable bundle is decided under the row lock: another caller's refresh may have rotated (and deleted) the
  // secret this unlocked read named.
  let refreshed: { token: string; refreshed: boolean };
  try {
    refreshed = await refreshPlanTokenSerialized(core, poolCredentialStore, {
      organizationId,
      userId: null,
      credentialId: accountId,
    });
  } catch (err) {
    throw poolError(err);
  }
  // Review pool WR-03: a refresh that lost plan usage stored its token but took the account out of rotation.
  if (refreshed.refreshed) {
    const [after] = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx
        .select({ credentialState: accountPoolAccounts.credentialState })
        .from(accountPoolAccounts)
        .where(eq(accountPoolAccounts.id, accountId)),
    );
    if (after?.credentialState !== "ok") throw new PoolCredentialUnavailableError("needs_sign_in");
  }
  return refreshed.token;
}

// ---------------------------------------------------------------- no live grant left behind (review pool WR-02)

/** Why a server-held account's grant is revoked (audited as `reason`). */
export type PoolGrantRevokeReason = "removed" | "reconnected";

/**
 * ADR-0017's disconnect contract for a server-held ChatGPT account (review pool WR-02): once the caller's transaction
 * commits (the account removed, or its bundle replaced by Connect again), the bundle's refresh token and then its access
 * token are revoked at the issuer with the members' own helper (`revokeTokens`, RFC 7009), best effort. The outcome is
 * audited `account_pool.grant_revoked` (`result` `revoked` or `failed`, ids only, as the transaction's actor) and a
 * failure is logged by account id and code only; neither ever undoes or blocks the write. A bundle that does not open or
 * holds no token (a dead grant was wiped) has nothing to revoke: nothing is called or audited. `raw` never leaves here.
 */
export function revokeServerChatgptGrantAfterCommit(
  core: Core,
  tx: Tx,
  accountId: string,
  raw: string | null,
  reason: PoolGrantRevokeReason,
): void {
  const parsed = raw === null ? null : TokenBundle.safeParse(parseJson(raw));
  if (!parsed?.success) return;
  const bundle = parsed.data;
  const ctx = tenantOf(tx);
  const actor: TenantCtx = {
    organizationId: ctx.organizationId,
    userId: ctx.userId ?? null,
    sessionId: ctx.sessionId ?? null,
    clientKind: ctx.clientKind ?? null,
  };
  ctx.afterCommit(async () => {
    const revoked = await revokeGrant(core, bundle);
    if (!revoked) {
      core.log.warn(
        { accountId, code: "revoke_failed" },
        "chatgpt pool grant could not be revoked at the issuer",
      );
    }
    try {
      await core.db.withTenant(actor, (atx) =>
        core.audit.record(atx, {
          action: "account_pool.grant_revoked",
          resourceType: "account_pool_account",
          resourceId: accountId,
          ...(actor.userId ? {} : { actorKind: "system" as const }),
          metadata: {
            provider: "chatgpt",
            kind: "server_chatgpt",
            reason,
            result: revoked ? "revoked" : "failed",
          },
        }),
      );
    } catch (err) {
      core.log.warn(
        { accountId, error: (err as Error | undefined)?.name },
        "chatgpt pool grant revocation could not be audited",
      );
    }
  });
}

/** Revokes the refresh token, then the access token; true only when the issuer accepted both. Never throws. */
async function revokeGrant(core: Core, bundle: TokenBundle): Promise<boolean> {
  let accepted = true;
  const tracked = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    try {
      const res = await fetch(input, init);
      if (!res.ok) accepted = false;
      return res;
    } catch (err) {
      accepted = false;
      throw err;
    }
  };
  try {
    const d = await discover(core);
    if (!d.revocationEndpoint) return false;
    await revokeTokens(d, { token: bundle.refreshToken, clientId: bundle.clientId }, tracked as typeof fetch);
    await revokeTokens(d, { token: bundle.accessToken, clientId: bundle.clientId }, tracked as typeof fetch);
  } catch {
    return false;
  }
  return accepted;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the server's keep-alive (ADR-0048)

/** What one keep-alive did (logged by account id and outcome only). */
export type ServerChatgptKeepAliveOutcome =
  /** The refresh token was used and rotated. */
  | "refreshed"
  /** Not due any more under its lock (refreshed meanwhile): nothing to do. */
  | "fresh"
  /** The grant is dead: `needs_sign_in` (`refresh_failed`), tokens wiped, audited, admins alerted. */
  | "needs_sign_in"
  /** A passing failure: `refresh_failures` + 1, left for the next tick. */
  | "transient"
  /** Not this tenant's, removed, disabled, of another kind or already needing a sign-in: nothing done. */
  | "skipped";

/**
 * Keeps one server-held ChatGPT account alive (07.18.1, D-03; ADR-0048: through its holder, never a model call): re-read
 * in its tenant (RLS: a payload naming another organization's account finds nothing), then the shared serialized
 * refresh, forced only while the row is still the one read here (`last_refresh_at`) and still due under its lock. A
 * dead grant takes the account out of rotation (`poolCredentialStore.markDead`); a transient error counts
 * `refresh_failures` and leaves it for the next tick. Never throws, never logs or returns a token.
 */
export async function keepAliveServerChatgpt(
  core: Core,
  target: PoolAccountTarget,
): Promise<ServerChatgptKeepAliveOutcome> {
  const { organizationId, accountId } = target;
  const tenant = { organizationId, userId: null };
  const readRow = (tx: Tx, lock: boolean) => {
    const q = tx
      .select()
      .from(accountPoolAccounts)
      .where(
        and(
          eq(accountPoolAccounts.id, accountId),
          eq(accountPoolAccounts.organizationId, organizationId),
          eq(accountPoolAccounts.kind, "server_chatgpt"),
          isNull(accountPoolAccounts.removedAt),
        ),
      );
    return lock ? q.for("update") : q;
  };
  try {
    const [row] = await core.db.withTenant(tenant, (tx) => readRow(tx, false));
    if (!row?.enabled || !usableRow(row)) return "skipped";
    const res = await refreshPlanTokenSerialized(
      core,
      poolCredentialStore,
      { organizationId, userId: null, credentialId: accountId },
      { since: poolCredentialStore.updatedAtOf(row) },
    );
    return res.refreshed ? "refreshed" : "fresh";
  } catch (err) {
    if (err instanceof ModelUnavailableError) {
      if (err.reason !== "needs_reconnect") return "skipped";
      core.log.warn(
        { accountId, code: "needs_sign_in" },
        "chatgpt pool keep-alive: the account needs a sign-in",
      );
      return "needs_sign_in";
    }
    const code = err instanceof PlanTokenUnavailableError ? err.code : "error";
    core.log.warn({ accountId, code }, "chatgpt pool keep-alive refresh failed; retried next tick");
    try {
      await core.db.withTenant(tenant, async (tx) => {
        const [row] = await readRow(tx, true);
        if (row && row.credentialState === "ok") {
          await recordTransientFailure(tx, core, row, {
            reportedExpiresAt: null,
            now: new Date(),
            source: "server",
          });
        }
      });
    } catch (countErr) {
      core.log.warn(
        { accountId, err: { name: (countErr as Error)?.name } },
        "chatgpt pool keep-alive could not count a failure",
      );
    }
    return "transient";
  }
}
