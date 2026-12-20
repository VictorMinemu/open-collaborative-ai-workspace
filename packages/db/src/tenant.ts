import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

export type AppDb = NodePgDatabase;
/** Transaction handle passed to every domain query. */
export type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface TenantCtx {
  organizationId: string;
  /** Acting user (for policies/audit context); null for system/agent/device actions. */
  userId?: string | null;
  /** Session of the acting user's request; audit rows default to it (ORG-05, AUTH-05). */
  sessionId?: string | null;
  /** Client kind of that session (web, desktop, mobile); audit rows default to it. */
  clientKind?: string | null;
}

export type AfterCommit = (cb: () => Promise<void> | void) => void;

interface TxContext extends TenantCtx {
  afterCommit: AfterCommit;
  /**
   * Identity of the outermost transaction, shared by its savepoints (they copy the parent context). Lets a helper keep
   * per-transaction state that savepoints join, e.g. realtime publishing every access invalidation of a transaction
   * before any of its frames (07.9 fan-out).
   */
  root: object;
}
const txContexts = new WeakMap<object, TxContext>();

/**
 * Tenant context + after-commit registrar of a transaction opened by withTenant(). Lets helpers such as
 * `audit.record(tx, …)` and `realtime.appendEvent(tx, …)` take only `tx`. Throws for foreign transactions.
 */
export function tenantOf(tx: Tx): TxContext {
  const ctx = txContexts.get(tx);
  if (!ctx) throw new Error("transaction was not opened by withTenant()");
  return ctx;
}

/** Thrown inside a savepoint to roll it back while handing its result to the caller. */
class DiscardSavepoint<T> extends Error {
  constructor(readonly result: T) {
    super("savepoint discarded");
  }
}

/**
 * Runs `fn` in a savepoint of `tx` (a nested transaction with the same tenant context, so `tenantOf`, audit and realtime
 * work inside it). When `keep(result)` is false the savepoint is rolled back, every write of `fn` disappears and the
 * after-commit hooks `fn` registered are dropped (a rolled-back realtime event is never published); the result is
 * returned either way. A throw rolls the savepoint back and propagates.
 */
export async function withSavepoint<T>(
  tx: Tx,
  fn: (sp: Tx) => Promise<T>,
  keep: (result: T) => boolean,
): Promise<T> {
  const parent = tenantOf(tx);
  const buffered: Array<() => Promise<void> | void> = [];
  try {
    const result = await tx.transaction(async (sp) => {
      txContexts.set(sp, { ...parent, afterCommit: (cb) => void buffered.push(cb) });
      const out = await fn(sp);
      if (!keep(out)) throw new DiscardSavepoint(out);
      return out;
    });
    for (const cb of buffered) parent.afterCommit(cb);
    return result;
  } catch (err) {
    if (err instanceof DiscardSavepoint) return err.result as T;
    throw err;
  }
}

export interface TenantDb {
  /**
   * The ONLY entrypoint for domain (schema `app`) queries. Opens a transaction, sets the tenant context with
   * transaction-scoped set_config (RLS reads it), runs `fn`, commits, then runs after-commit callbacks
   * (e.g. Redis publish) — never publish inside the transaction.
   */
  withTenant<T>(
    ctx: TenantCtx,
    fn: (tx: Tx, afterCommit: AfterCommit) => Promise<T>,
    options?: { isolationLevel: "repeatable read" },
  ): Promise<T>;
  /** Pre-tenant lookups via narrow SECURITY DEFINER functions (bearer tokens, pairing codes). */
  lookups: {
    /** Deployment startup only. The database advances the shared marker on policy changes. */
    observeMiniAppPolicy(fingerprint: string, enabled: boolean): Promise<number>;
    miniAppPolicyCurrent(generation: number, fingerprint: string): Promise<boolean>;
    /** A lookup alone confers no access. An anonymous call rechecks the exact link inside withTenant. */
    miniAppByDigest(
      digest: string,
    ): Promise<{ organizationId: string; appId: string; linkId: string } | null>;
    /** Bootstrap and routing only. These never grant access or return member content. */
    mcpCurrent(generation: number, fingerprint: string): Promise<boolean>;
    fenceMcpInstallation(
      enabled: boolean,
      operatorGeneration: number,
      fingerprint: string,
    ): Promise<number | null>;
    mcpLink(
      issuer: string,
      resource: string,
      subjectKey: string,
      clientId: string,
    ): Promise<{ organizationId: string; userId: string; linkId: string } | null>;
    agentCredentialByTokenHash(
      tokenHash: string,
    ): Promise<{ credentialId: string; organizationId: string; agentId: string | null } | null>;
    deviceEnrollmentByCodeHash(codeHash: string): Promise<{
      organizationId: string;
      userId: string;
      expiresAt: string;
      consumedAt: string | null;
    } | null>;
    /** ADR-0104 transition mode only: an unbound, live device by its legacy token hash. Ids only. */
    legacyDeviceByTokenHash(
      tokenHash: string,
    ): Promise<{ deviceId: string; organizationId: string; ownerUserId: string } | null>;
  };
  /** Health probe. */
  ping(): Promise<void>;
  close(): Promise<void>;
  pool: pg.Pool;
}

export function createTenantDb(
  connectionString: string,
  opts: { max?: number; onIdleError?: (error: Error) => void } = {},
): TenantDb {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 });
  // An idle client whose connection drops (Postgres restart, admin termination) emits `error` on the
  // pool; unhandled, that crashes the process. The client is discarded and the next query reconnects.
  pool.on("error", (error) => opts.onIdleError?.(error));
  // A checked-out client whose connection drops (e.g. mid-transaction during a Postgres restart) emits
  // `error` on the client itself, where the pool's idle listener is not attached: without this listener
  // the process crashes. The in-flight query still rejects normally; the pool discards the dead client.
  pool.on("connect", (client) => {
    client.on("error", (error) => opts.onIdleError?.(error));
  });
  const db = drizzle({ client: pool });

  async function withTenant<T>(
    ctx: TenantCtx,
    fn: (tx: Tx, afterCommit: AfterCommit) => Promise<T>,
    options?: { isolationLevel: "repeatable read" },
  ) {
    if (!ctx.organizationId) throw new Error("withTenant requires an organizationId");
    const after: Array<() => Promise<void> | void> = [];
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.organization_id', ${ctx.organizationId}, true), set_config('app.user_id', ${ctx.userId ?? ""}, true),
          set_config('app.session_id', ${ctx.sessionId ?? ""}, true)`,
      );
      const afterCommit: AfterCommit = (cb) => {
        after.push(cb);
      };
      txContexts.set(tx, {
        organizationId: ctx.organizationId,
        userId: ctx.userId ?? null,
        sessionId: ctx.sessionId ?? null,
        clientKind: ctx.clientKind ?? null,
        afterCommit,
        root: {},
      });
      return fn(tx, afterCommit);
    }, options);
    for (const cb of after) {
      try {
        await cb();
      } catch (err) {
        // After-commit hooks are hints (e.g. Redis publish); clients recover gaps via seq replay.
        console.error("after-commit callback failed", err);
      }
    }
    return result;
  }

  async function one<R>(text: string, value: string): Promise<R | null> {
    const res = await pool.query(text, [value]);
    return (res.rows[0] as R | undefined) ?? null;
  }

  return {
    withTenant,
    pool,
    lookups: {
      async observeMiniAppPolicy(fingerprint, enabled) {
        const result = await pool.query<{ generation: number }>(
          "select app.observe_mini_app_policy($1,$2) as generation",
          [fingerprint, enabled],
        );
        const generation = result.rows[0]?.generation;
        if (!generation || !Number.isSafeInteger(generation)) throw new Error("Mini app policy unavailable");
        return generation;
      },
      async miniAppPolicyCurrent(generation, fingerprint) {
        const result = await pool.query<{ valid: boolean }>(
          "select app.mini_app_policy_current($1,$2) as valid",
          [generation, fingerprint],
        );
        return result.rows[0]?.valid === true;
      },
      miniAppByDigest: (digest) =>
        one(
          'select organization_id as "organizationId",app_id as "appId",link_id as "linkId" from app.lookup_mini_app_public($1)',
          digest,
        ),
      async mcpCurrent(generation, fingerprint) {
        const result = await pool.query<{ ok: boolean | null }>(
          "select app.mcp_current_installation($1,$2) as ok",
          [generation, fingerprint],
        );
        return result.rows[0]?.ok === true;
      },
      async fenceMcpInstallation(enabled, operatorGeneration, fingerprint) {
        const result = await pool.query<{ generation: number | null }>(
          "select app.mcp_start_installation($1,$2,$3) as generation",
          [enabled, operatorGeneration, fingerprint],
        );
        return result.rows[0]?.generation ?? null;
      },
      async mcpLink(issuer, resource, subjectKey, clientId) {
        const result = await pool.query<{ organizationId: string; userId: string; linkId: string }>(
          'select organization_id as "organizationId",user_id as "userId",link_id as "linkId" from app.mcp_link_route($1,$2,$3,$4)',
          [issuer, resource, subjectKey, clientId],
        );
        return result.rows.length === 1 ? result.rows[0]! : null;
      },
      agentCredentialByTokenHash: (h) =>
        one(
          'select credential_id as "credentialId", organization_id as "organizationId", agent_id as "agentId" from app.lookup_agent_credential($1)',
          h,
        ),
      deviceEnrollmentByCodeHash: (h) =>
        one(
          'select organization_id as "organizationId", user_id as "userId", expires_at::text as "expiresAt", consumed_at::text as "consumedAt" from app.lookup_device_enrollment($1)',
          h,
        ),
      legacyDeviceByTokenHash: (h) =>
        one(
          'select device_id as "deviceId", organization_id as "organizationId", owner_user_id as "ownerUserId" from app.lookup_legacy_device_token($1)',
          h,
        ),
    },
    async ping() {
      await pool.query("select 1");
    },
    async close() {
      await pool.end();
    },
  };
}
