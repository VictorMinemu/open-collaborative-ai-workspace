import { randomInt, randomUUID } from "node:crypto";
import {
  type AiChatPolicy,
  CHATGPT_MANAGE_USAGE_URL,
  type ChatgptPlanState,
  type ChatgptPlanStatus,
  POOL_KEEPALIVE,
} from "@ocw/contracts";
import { type Tx, tenantOf, userModelCredentials } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../../core";
import { ModelUnavailableError, PlanTokenUnavailableError } from "../errors";
import {
  DEFAULT_CHATGPT_AUTH_BASE_URL,
  type Discovery,
  discovery,
  OAuthError,
  PLAN_SCOPE,
  refreshTokens,
  revokeTokens,
} from "./oauth";

/**
 * A member's own ChatGPT plan sign-in (D-01, D-02: never pooled). The token bundle is sealed in `app.secrets`
 * (kind `user_model_credential`) with AAD `<orgId>:<userId>:chatgpt_plan`; the `user_model_credentials` row holds
 * identity metadata and status only. Every function takes the REQUESTER's user id and reads that row alone: no
 * caller can name another member's credential (T-05-02-01).
 */

export type CredentialRow = typeof userModelCredentials.$inferSelect;

export const TokenBundle = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** ISO time the access token expires. */
  expiresAt: z.string(),
  /** The issued `oaiapp_…` client id (refreshes use it, 05-05). */
  clientId: z.string().min(1),
});
export type TokenBundle = z.infer<typeof TokenBundle>;

export interface CredentialMeta {
  issuedClientId: string | null;
  subject: string | null;
  email: string | null;
  planType: string | null;
  scopes: string[];
}

/** Scope without which plan usage is disabled for the account (developers.openai.com/siwc). */
export const PLAN_USAGE_SCOPE = PLAN_SCOPE;

/** The issuer the API signs members in with: OpenAI, or the fake in tests (P-12: the override is test-only). */
export const authBaseOf = (core: Core) => core.env.OCW_CHATGPT_AUTH_BASE_URL ?? DEFAULT_CHATGPT_AUTH_BASE_URL;

/** An access token expiring within this window is refreshed before use. */
export const REFRESH_WINDOW_MS = 5 * 60_000;
/** Cross-instance refresh lock (Redis NX) and how long a caller waits for another refresh to land. */
const REFRESH_LOCK_MS = 30_000;
const REFRESH_WAIT_MS = 35_000;
const REFRESH_POLL_MS = 150;
export const refreshLockKey = (credentialId: string) => `ocw:ai:siwc-refresh:${credentialId}`;
const RELEASE_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export const credentialAad = (organizationId: string, userId: string) =>
  `${organizationId}:${userId}:chatgpt_plan`;

/** Redis key of the member's cached model catalog (catalog.ts); dropped whenever the tokens change. */
export const catalogCacheKey = (credentialId: string) => `ocw:ai:catalog:${credentialId}`;

/** The requester's own ChatGPT plan credential row, or null. */
export async function credentialOf(tx: Tx, userId: string): Promise<CredentialRow | null> {
  const [row] = await tx
    .select()
    .from(userModelCredentials)
    .where(and(eq(userModelCredentials.userId, userId), eq(userModelCredentials.provider, "chatgpt_plan")))
    .limit(1);
  return row ?? null;
}

/**
 * Seals the bundle and upserts the member's row (status `connected`). A previous bundle's secret is deleted, and
 * the catalog cache is dropped so the new token's catalog is fetched.
 */
export async function storeCredential(
  tx: Tx,
  core: Core,
  userId: string,
  bundle: TokenBundle,
  meta: CredentialMeta,
): Promise<CredentialRow> {
  const { organizationId } = tenantOf(tx);
  const previous = await credentialOf(tx, userId);
  const secretId = await core.secrets.putSealed(tx, {
    name: "ChatGPT plan sign-in",
    kind: "user_model_credential",
    provider: "chatgpt_plan",
    value: JSON.stringify(TokenBundle.parse(bundle)),
    aad: credentialAad(organizationId, userId),
  });
  const now = new Date().toISOString();
  const values = {
    secretId,
    issuedClientId: meta.issuedClientId,
    subject: meta.subject,
    email: meta.email,
    planType: meta.planType,
    scopes: meta.scopes,
    accessExpiresAt: bundle.expiresAt,
    status: (meta.scopes.includes(PLAN_USAGE_SCOPE)
      ? "connected"
      : "plan_usage_disabled") as CredentialRow["status"],
    lastError: null,
    updatedAt: now,
  };
  const [row] = await tx
    .insert(userModelCredentials)
    .values({ organizationId, userId, provider: "chatgpt_plan", connectedAt: now, ...values })
    .onConflictDoUpdate({
      target: [
        userModelCredentials.organizationId,
        userModelCredentials.userId,
        userModelCredentials.provider,
      ],
      set: { ...values, connectedAt: now },
    })
    .returning();
  if (!row) throw new Error("credential upsert returned no row");
  if (previous?.secretId && previous.secretId !== secretId) await core.secrets.remove(tx, previous.secretId);
  await core.bus.pub.del(catalogCacheKey(row.id)).catch(() => 0);
  return row;
}

/** Opens a sealed token bundle with its owner's AAD; null when it does not open or does not parse. */
async function openSealedBundle(
  tx: Tx,
  core: Core,
  secretId: string,
  aad: string,
): Promise<TokenBundle | null> {
  try {
    return TokenBundle.parse(JSON.parse(await core.secrets.revealSealed(tx, secretId, aad)));
  } catch {
    return null;
  }
}

async function openBundle(
  tx: Tx,
  core: Core,
  secretId: string,
  organizationId: string,
  userId: string,
): Promise<TokenBundle | null> {
  return openSealedBundle(tx, core, secretId, credentialAad(organizationId, userId));
}

/** Whether the bundle's access token is still good for more than the refresh window. */
export const freshBundle = (b: TokenBundle) => Date.parse(b.expiresAt) - Date.now() > REFRESH_WINDOW_MS;
const fresh = freshBundle;

/**
 * A terminal refresh failure (the grant is dead): the member must reconnect. The sealed bundle is deleted, the row
 * keeps identity metadata with status `needs_reconnect` and the error code, and the change is audited.
 */
async function markNeedsReconnect(tx: Tx, core: Core, row: CredentialRow, reason: string): Promise<void> {
  await tx
    .update(userModelCredentials)
    .set({
      status: "needs_reconnect",
      secretId: null,
      lastError: reason,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(userModelCredentials.id, row.id));
  if (row.secretId) await core.secrets.remove(tx, row.secretId);
  await core.audit.record(tx, {
    action: "ai_credential.refresh_failed",
    resourceType: "user_model_credential",
    resourceId: row.id,
    metadata: { provider: "chatgpt_plan", reason },
  });
  await core.bus.pub.del(catalogCacheKey(row.id)).catch(() => 0);
}

// ---------------------------------------------------------------- one serialized refresher (07.18.1, D-03)

/** Which credential a refresh is for: its organization, its owner (null for an organization-held one) and its id. */
export interface PlanCredentialRef {
  organizationId: string;
  userId: string | null;
  credentialId: string;
}

/**
 * Where a Sign in with ChatGPT token bundle lives (07.18.1, D-03): one implementation per row kind, so ONE serialized
 * refresher (`refreshPlanTokenSerialized`) serves a member's own sign-in (ADR-0017, `memberCredentialStore`) and the
 * organization's server-held pool accounts (`account-pool/server-chatgpt.ts`). SIWC refresh tokens rotate and a reused
 * one logs the account out, so there is never a second refresher. Every method runs in the refresher's own tenant
 * transaction; none returns or logs a token.
 */
export interface PlanCredentialStore<Row> {
  /** The `provider` field of the refresher's log line. */
  readonly provider: string;
  /** The cross-instance Redis lock (`SET NX PX`) of one credential. */
  lockKey(credentialId: string): string;
  /** The tenant the refresher's transactions run in (RLS: another organization's row is not there). */
  tenant(ref: PlanCredentialRef): { organizationId: string; userId: string | null };
  /** The credential's row, locked `for update`; null when it is not there (`not_connected`). */
  lock(tx: Tx, credentialId: string): Promise<Row | null>;
  /** Whether the row still holds a usable sign-in (else `needs_reconnect`, nothing asked of the issuer). */
  usable(row: Row): boolean;
  secretIdOf(row: Row): string | null;
  /** The AAD its bundle is sealed with. */
  aad(ref: PlanCredentialRef): string;
  /** The row's "last refreshed" marker: a keep-alive's forced refresh is due only while it is unchanged. */
  updatedAtOf(row: Row): string;
  /** When the stored access token expires, as the row records it. */
  accessExpiresAtOf(row: Row): string | null;
  /** Seals the rotated bundle, points the row at it and deletes the previous secret, atomically in `tx`. */
  storeRotated(
    tx: Tx,
    core: Core,
    row: Row,
    ref: PlanCredentialRef,
    next: TokenBundle,
    scopes: string[] | null,
  ): Promise<void>;
  /** The grant is dead (a terminal refresh error `code`): take the credential out of use, delete its secret, audit. */
  markDead(tx: Tx, core: Core, row: Row, code: string): Promise<void>;
  /**
   * 07.18.1 review pool WR-04: the usable row's sealed bundle does not open or parse under the row lock (a secret-store
   * key change, an AAD mismatch, a stray "{}"). A shared pool account must leave the rotation (and alert its admins);
   * absent = nothing to record (a member's status is re-derived at the next send).
   */
  markUnreadable?(tx: Tx, core: Core, row: Row): Promise<void>;
}

/** A member's own ChatGPT plan sign-in (`user_model_credentials`, AAD `<org>:<user>:chatgpt_plan`). */
export const memberCredentialStore: PlanCredentialStore<CredentialRow> = {
  provider: "chatgpt_plan",
  lockKey: refreshLockKey,
  tenant: (ref) => ({ organizationId: ref.organizationId, userId: ref.userId }),
  async lock(tx, credentialId) {
    const [row] = await tx
      .select()
      .from(userModelCredentials)
      .where(eq(userModelCredentials.id, credentialId))
      .for("update");
    return row ?? null;
  },
  usable: (row) => row.status !== "needs_reconnect" && row.secretId !== null,
  secretIdOf: (row) => row.secretId,
  aad: (ref) => credentialAad(ref.organizationId, ref.userId ?? ""),
  updatedAtOf: (row) => row.updatedAt,
  accessExpiresAtOf: (row) => row.accessExpiresAt,
  async storeRotated(tx, core, row, ref, next, scopes) {
    const secretId = await core.secrets.putSealed(tx, {
      name: "ChatGPT plan sign-in",
      kind: "user_model_credential",
      provider: "chatgpt_plan",
      value: JSON.stringify(next),
      aad: credentialAad(ref.organizationId, ref.userId ?? ""),
    });
    await tx
      .update(userModelCredentials)
      .set({
        secretId,
        accessExpiresAt: next.expiresAt,
        lastError: null,
        updatedAt: new Date().toISOString(),
        ...(scopes
          ? {
              scopes,
              status: (scopes.includes(PLAN_USAGE_SCOPE)
                ? "connected"
                : "plan_usage_disabled") as CredentialRow["status"],
            }
          : {}),
      })
      .where(eq(userModelCredentials.id, row.id));
    if (row.secretId) await core.secrets.remove(tx, row.secretId);
  },
  markDead: (tx, core, row, code) => markNeedsReconnect(tx, core, row, code),
};

type RefreshOutcome =
  | { kind: "token"; token: string; refreshed: boolean }
  | { kind: "wait" }
  | { kind: "refused"; reason: "not_connected" | "needs_reconnect" }
  | { kind: "transient"; code: string };

/**
 * A keep-alive's forced refresh (07.13.1.1.1, D-09): refresh even a fresh access token, but only while the row is still
 * the one the keep-alive read (`since` = its `updated_at`) and still due (untouched for `POOL_KEEPALIVE.idleRefreshMs`
 * or expiring within `POOL_KEEPALIVE.refreshWithinMs`). A refresh by anyone else moves `updated_at`, so a waiter never
 * refreshes a second time (a reused refresh token would log the member out).
 */
export interface ForceRefresh {
  since: string;
}

function dueUnderLock<Row>(
  store: PlanCredentialStore<Row>,
  row: Row,
  force: ForceRefresh | undefined,
  now: number,
): boolean {
  if (!force) return false;
  const updated = new Date(store.updatedAtOf(row)).getTime();
  if (updated !== new Date(force.since).getTime()) return false;
  const expiresAt = store.accessExpiresAtOf(row);
  const expires = expiresAt === null ? null : new Date(expiresAt).getTime();
  return (
    now - updated >= POOL_KEEPALIVE.idleRefreshMs ||
    (expires !== null && expires - now <= POOL_KEEPALIVE.refreshWithinMs)
  );
}

/**
 * One attempt, in its OWN transaction (so a dead-grant transition commits even though the caller's send then fails):
 * lock the credential row (`select … for update`), re-read the bundle, and only the holder of the Redis lock calls the
 * token endpoint; the rotated bundle and the new expiry are stored atomically.
 */
async function refreshAttempt<Row>(
  core: Core,
  store: PlanCredentialStore<Row>,
  ref: PlanCredentialRef,
  holdsLock: boolean,
  auth: () => Promise<Discovery>,
  force?: ForceRefresh,
): Promise<RefreshOutcome> {
  return core.db.withTenant(store.tenant(ref), async (tx) => {
    const row = await store.lock(tx, ref.credentialId);
    if (!row) return { kind: "refused", reason: "not_connected" };
    const secretId = store.secretIdOf(row);
    if (!store.usable(row) || !secretId) return { kind: "refused", reason: "needs_reconnect" };
    const bundle = await openSealedBundle(tx, core, secretId, store.aad(ref));
    if (!bundle) {
      await store.markUnreadable?.(tx, core, row);
      return { kind: "refused", reason: "needs_reconnect" };
    }
    if (fresh(bundle) && !dueUnderLock(store, row, force, Date.now()))
      return { kind: "token", token: bundle.accessToken, refreshed: false };
    if (!holdsLock) return { kind: "wait" };

    let tokens: Awaited<ReturnType<typeof refreshTokens>>;
    try {
      tokens = await refreshTokens(await auth(), {
        refreshToken: bundle.refreshToken,
        clientId: bundle.clientId,
      });
    } catch (err) {
      const e = err instanceof OAuthError ? err : null;
      core.log.warn(
        {
          provider: store.provider,
          code: e?.code ?? "error",
          status: e?.status ?? null,
          terminal: !!e?.terminal,
        },
        "chatgpt plan token refresh failed",
      );
      if (e?.terminal) {
        await store.markDead(tx, core, row, e.code);
        return { kind: "refused", reason: "needs_reconnect" };
      }
      return { kind: "transient", code: e?.code ?? "unavailable" };
    }
    const next: TokenBundle = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? bundle.refreshToken,
      expiresAt: new Date(Date.now() + tokens.expiresIn * 1000).toISOString(),
      clientId: bundle.clientId,
    };
    await store.storeRotated(tx, core, row, ref, next, tokens.scopes);
    return { kind: "token", token: next.accessToken, refreshed: true };
  });
}

/**
 * Serialized refresh (Pitfall 2; 07.18.1 D-03): SIWC refresh tokens rotate and a reused one logs the account out, so
 * exactly one caller across every API instance refreshes. A caller takes the Redis lock (`SET NX PX`) and the row lock;
 * a caller without the Redis lock never refreshes: it re-reads under the row lock until the new token is there.
 * `force` = a keep-alive's forced refresh. Missing → `ModelUnavailableError("not_connected")`; unusable or a dead
 * grant → `ModelUnavailableError("needs_reconnect")` (after `store.markDead`); an auth outage →
 * `PlanTokenUnavailableError` (nothing cleared). Never inside a caller's transaction; never logs or returns a token
 * to a client.
 */
export async function refreshPlanTokenSerialized<Row>(
  core: Core,
  store: PlanCredentialStore<Row>,
  ref: PlanCredentialRef,
  force?: ForceRefresh,
): Promise<{ token: string; refreshed: boolean }> {
  const redis = core.bus.pub;
  const key = store.lockKey(ref.credentialId);
  const me = randomUUID();
  const deadline = Date.now() + REFRESH_WAIT_MS;
  let d: Discovery | null = null;
  const auth = async () => {
    d ??= await discovery(authBaseOf(core));
    return d;
  };
  for (;;) {
    const holdsLock =
      (await redis
        .set(key, me, { condition: "NX", expiration: { type: "PX", value: REFRESH_LOCK_MS } })
        .catch(() => null)) === "OK";
    let outcome: RefreshOutcome;
    try {
      outcome = await refreshAttempt(core, store, ref, holdsLock, auth, force);
    } finally {
      if (holdsLock) await redis.eval(RELEASE_LOCK, { keys: [key], arguments: [me] }).catch(() => 0);
    }
    switch (outcome.kind) {
      case "token":
        return { token: outcome.token, refreshed: outcome.refreshed };
      case "refused":
        throw new ModelUnavailableError(outcome.reason);
      case "transient":
        throw new PlanTokenUnavailableError(outcome.code);
      case "wait":
        if (Date.now() > deadline) throw new PlanTokenUnavailableError("refresh_timeout");
        await new Promise((r) => setTimeout(r, REFRESH_POLL_MS));
    }
  }
}

/**
 * The requester's current access token, refreshed first when it expires within 5 minutes (serialized, see
 * `refreshPlanTokenSerialized`). Missing → `not_connected`; unusable or a dead grant → `needs_reconnect`; an auth outage →
 * `PlanTokenUnavailableError` (nothing cleared). Never log or return the result to a client.
 */
export async function accessTokenFor(tx: Tx, core: Core, userId: string): Promise<string> {
  const row = await credentialOf(tx, userId);
  if (!row) throw new ModelUnavailableError("not_connected");
  if (!row.secretId) throw new ModelUnavailableError("needs_reconnect");
  const { organizationId } = tenantOf(tx);
  const bundle = await openBundle(tx, core, row.secretId, organizationId, userId);
  if (bundle && fresh(bundle)) return bundle.accessToken;
  // An unreadable bundle is decided under the row lock: another send's refresh may have rotated (and deleted) the
  // secret this unlocked read named, so only the locked re-read can tell a rotation from a dead credential.
  return (
    await refreshPlanTokenSerialized(core, memberCredentialStore, {
      organizationId,
      userId,
      credentialId: row.id,
    })
  ).token;
}

// ---------------------------------------------------------------- 07.13.1.1.1 (D-09): the members' keep-alive

/** One keep-alive job's credential (ids only, as `chatgpt_plan.keepalive` carries them). */
export interface KeepAliveTarget {
  organizationId: string;
  userId: string;
  credentialId: string;
}

export type KeepAliveOutcome =
  /** The refresh token was used and rotated. */
  | "refreshed"
  /** Not due any more under its lock (refreshed meanwhile): nothing to do. */
  | "fresh"
  /** Not this tenant's, not this member's, not usable or already needing a reconnect: nothing done. */
  | "skipped"
  /** The grant is dead: `needs_reconnect`, the secret deleted, audited `ai_credential.refresh_failed`. */
  | "needs_reconnect"
  /** A passing failure: left as is for the next day. */
  | "transient";

const KEEPALIVE_DAILY_MAX = 1000;
const KEEPALIVE_CHUNK = 50;
const KEEPALIVE_SPREAD_MS = 3_600_000;
const KEEPALIVE_SINGLETON_SECONDS = 3600;
/** `chatgpt_plan.keepalive_tick`: once a day at a fixed UTC minute. */
export const CHATGPT_KEEPALIVE_CRON = "29 3 * * *";
export const chatgptKeepAliveKey = (credentialId: string) => `chatgpt_plan.keepalive:${credentialId}`;

/**
 * Keeps one member's own ChatGPT sign-in alive (D-09, ADR-0017): re-read in that member's tenant (RLS; a payload naming
 * another organization's or another member's credential finds nothing), then the serialized refresh (Redis `SET NX` +
 * row lock: one refresher across instances), forced only while the row is still the one read here and still due under
 * its lock. A dead grant becomes `needs_reconnect` (the existing path and audit); a transient error leaves it for the
 * next day. Never throws, never logs or returns a token: logs carry the credential id and a code only.
 */
export async function keepAliveCredential(core: Core, target: KeepAliveTarget): Promise<KeepAliveOutcome> {
  const { organizationId, userId, credentialId } = target;
  try {
    const row = await core.db.withTenant({ organizationId, userId }, async (tx) => {
      const [r] = await tx
        .select()
        .from(userModelCredentials)
        .where(
          and(
            eq(userModelCredentials.id, credentialId),
            eq(userModelCredentials.organizationId, organizationId),
            eq(userModelCredentials.userId, userId),
            eq(userModelCredentials.provider, "chatgpt_plan"),
          ),
        );
      return r ?? null;
    });
    if (!row?.secretId || (row.status !== "connected" && row.status !== "plan_usage_disabled"))
      return "skipped";
    const res = await refreshPlanTokenSerialized(
      core,
      memberCredentialStore,
      { organizationId, userId, credentialId },
      { since: row.updatedAt },
    );
    return res.refreshed ? "refreshed" : "fresh";
  } catch (err) {
    if (err instanceof ModelUnavailableError) {
      if (err.reason === "needs_reconnect") {
        core.log.warn(
          { credentialId, code: "needs_reconnect" },
          "chatgpt plan keep-alive: sign-in needs a reconnect",
        );
        return "needs_reconnect";
      }
      return "skipped";
    }
    const code = err instanceof PlanTokenUnavailableError ? err.code : "error";
    core.log.warn({ credentialId, code }, "chatgpt plan keep-alive refresh failed; retried tomorrow");
    return "transient";
  }
}

export interface ChatgptKeepAliveTickResult {
  listed: number;
  queued: number;
  chunks: number;
}

/**
 * The daily tick (D-09): the due members' sign-ins (`app.due_chatgpt_plan_credentials`, ids only, at most 1000 a day,
 * oldest first) in chunks of 50; one `chatgpt_plan.keepalive` job per credential, enqueued in that credential's tenant
 * transaction with a random `startAfter` within the next hour (the day's renewals spread over it) and the singleton key
 * `chatgpt_plan.keepalive:<credentialId>` for an hour (a repeated tick adds no duplicate).
 */
export async function chatgptKeepAliveTick(
  core: Core,
  now = new Date(),
): Promise<ChatgptKeepAliveTickResult> {
  const due = await core.db.pool.query<{ id: string; organization_id: string; user_id: string }>(
    "select id, organization_id, user_id from app.due_chatgpt_plan_credentials($1, $2)",
    [KEEPALIVE_DAILY_MAX, now.toISOString()],
  );
  const result: ChatgptKeepAliveTickResult = { listed: due.rows.length, queued: 0, chunks: 0 };
  for (let i = 0; i < due.rows.length; i += KEEPALIVE_CHUNK) {
    const chunk = due.rows.slice(i, i + KEEPALIVE_CHUNK);
    result.chunks++;
    const sent = await Promise.all(
      chunk.map(async (c) => {
        try {
          const id = await core.db.withTenant(
            { organizationId: c.organization_id, userId: c.user_id },
            (tx) =>
              core.jobs.sendInTx(
                tx,
                "chatgpt_plan.keepalive",
                { organizationId: c.organization_id, userId: c.user_id, credentialId: c.id },
                {
                  singletonKey: chatgptKeepAliveKey(c.id),
                  singletonSeconds: KEEPALIVE_SINGLETON_SECONDS,
                  startAfter: new Date(now.getTime() + randomInt(KEEPALIVE_SPREAD_MS)),
                },
              ),
          );
          return id !== null;
        } catch (err) {
          core.log.warn(
            { credentialId: c.id, err: { name: (err as Error)?.name } },
            "chatgpt plan keep-alive could not be queued",
          );
          return false;
        }
      }),
    );
    result.queued += sent.filter(Boolean).length;
  }
  if (result.listed > 0) core.log.info(result, "chatgpt plan keep-alive tick");
  return result;
}

/** `chatgpt_plan.keepalive_tick` once a day (UTC) → `chatgpt_plan.keepalive` per due credential. */
export function registerChatgptPlanJobs(core: Core): void {
  core.jobs.schedule("chatgpt_plan.keepalive_tick", CHATGPT_KEEPALIVE_CRON);
  core.jobs.work("chatgpt_plan.keepalive_tick", async () => {
    await chatgptKeepAliveTick(core);
  });
  // Two at once per instance: a slow token endpoint never holds every member's renewal.
  core.jobs.work(
    "chatgpt_plan.keepalive",
    async (data) => {
      await keepAliveCredential(core, data);
    },
    { localConcurrency: 2 },
  );
}

/**
 * Disconnect (D-02): revoke the refresh token, then the access token, at the auth server (best effort), then delete
 * the sealed secret and the row and audit it. Idempotent: a member without a connection is a no-op. Only the
 * requester's own row is ever touched.
 */
export async function disconnectCredential(tx: Tx, core: Core, userId: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .select()
    .from(userModelCredentials)
    .where(and(eq(userModelCredentials.userId, userId), eq(userModelCredentials.provider, "chatgpt_plan")))
    .for("update");
  if (!row) return;
  const bundle = row.secretId ? await openBundle(tx, core, row.secretId, organizationId, userId) : null;
  if (bundle) {
    const d = await discovery(authBaseOf(core)).catch(() => null);
    if (d) {
      await revokeTokens(d, { token: bundle.refreshToken, clientId: bundle.clientId });
      await revokeTokens(d, { token: bundle.accessToken, clientId: bundle.clientId });
    }
  }
  await tx.delete(userModelCredentials).where(eq(userModelCredentials.id, row.id));
  if (row.secretId) await core.secrets.remove(tx, row.secretId);
  await core.audit.record(tx, {
    action: "ai_credential.disconnected",
    resourceType: "user_model_credential",
    resourceId: row.id,
    metadata: { provider: "chatgpt_plan" },
  });
  await core.bus.pub.del(catalogCacheKey(row.id)).catch(() => 0);
}

/** Status of the member's plan sign-in for the UI (no token material, ever). */
export function planStatusOf(row: CredentialRow | null, policy: AiChatPolicy): ChatgptPlanStatus {
  const state: ChatgptPlanState = !policy.chatgptPlanEnabled
    ? "disabled_by_org"
    : !row
      ? "not_connected"
      : row.status;
  return {
    state,
    email: row?.email ?? null,
    planType: row?.planType ?? null,
    connectedAt: row ? new Date(row.connectedAt).toISOString() : null,
    welcomeSeen: row?.welcomeSeenAt != null,
    manageUsageUrl: CHATGPT_MANAGE_USAGE_URL,
  };
}
