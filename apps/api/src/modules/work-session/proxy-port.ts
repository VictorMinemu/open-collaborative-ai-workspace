import {
  type ModelProxyTokenClaims,
  POOL_PROVIDER_OF_RUNTIME,
  type PoolLimitReason,
  type RuntimeId,
} from "@ocw/contracts";
import { devices, type Tx, workPrompts, workSessions } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  type AccountPoolPort,
  markLimited,
  markNeedsSignIn,
  noAccountSentence,
  type PoolAccountRow,
  type PoolHealthPorts,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import { executionModel, matchesExecution } from "./execution-grant";
import type { SessionRow, WorkSessionService } from "./service";
import { ACTIVE_STATES } from "./states";

/**
 * What the model proxy knows about the session a `use: "session"` credential names (07.18.1, D-05, D-09), read in the
 * credential's organization: the session is live, on the credential's device and runtime, and runs on a pool account.
 * `account` is that account's row (null = gone), `usable` whether it may serve this session right now (the one usable
 * rule, `usableFor`, with the device's own proxy announcement). Never holds a credential.
 */
export interface ProxySession {
  sessionId: string;
  deviceId: string;
  runtime: RuntimeId;
  /** The session's owner. */
  createdBy: string;
  /**
   * Whom this request's usage is attributed to (D-10, plan 13), read when the request arrived: the author of the
   * session's running prompt, else the owner (`requesterOf`).
   */
  requesterUserId: string;
  execution?: { id: string; payerId: string; model: string } | undefined;
  poolAccountId: string;
  account: PoolAccountRow | null;
  usable: boolean;
}

/** `ensure`'s answer: the account the session runs on now, or why none can serve it (a sentence for the CLI). */
export type ProxyEnsureResult = { row: PoolAccountRow } | { none: true; message: string };

/** What an upstream answer said about the account a proxied request ran on (the model proxy's `AccountVerdict`). */
export type ProxyAccountVerdict =
  | { kind: "limited"; reason: PoolLimitReason; resetsAt: Date | null }
  | { kind: "auth_failed" };

export interface ProxyLimitedInput {
  sessionId: string;
  /** The pool account the upstream request ran on. */
  accountId: string;
  verdict: ProxyAccountVerdict;
  now: Date;
  /** Move the session on (`ensureAccount`); false = only cool or retire the account (the switch cap was reached). */
  move: boolean;
}

/**
 * The work-session side of the model proxy (07.18.1, D-05, D-09, D-11; ADR-0057). The proxy calls these inside its own
 * short tenant transaction (`withTenant({ organizationId: claims.org, userId: null })`), commits, and only then makes
 * the upstream call: no transaction is ever held across a stream.
 *
 * - `resolve` reads (no lock, no write) so parallel requests of one session stay concurrent; null = the credential no
 *   longer names a live pool session of its device and runtime (refused with the provider's auth error).
 * - `ensure` runs only when the sticky account cannot serve: it locks the session and calls the work-session service's
 *   own `ensureAccount` (one rule with the dispatch path) restricted to accounts the proxy can serve (review WR-04), so
 *   a switch writes the row, the `account.switched` line on `ws:<id>` and the `account_pool.switched` audit row exactly
 *   as a turn's dispatch would. The proxy never switches to a device's own sign-in slot or its own login: with nothing
 *   the proxy can serve left it answers "none" and the session keeps its account (the next dispatch applies the 07.18
 *   fallback, D-11).
 *
 * Plan 16 added `limited` (the proxy's limit and dead-credential reports); keep each member's contract as documented here.
 */
export interface ModelProxySessionPort {
  resolve(tx: Tx, claims: ModelProxyTokenClaims): Promise<ProxySession | null>;
  ensure(tx: Tx, sessionId: string): Promise<ProxyEnsureResult>;
  /** The person a proxied request of the session is attributed to (D-10): see `requesterOf`. */
  requesterOf(tx: Tx, sessionId: string): Promise<string | null>;
  /**
   * 07.18.1-16 (D-09, PROXY-05): the upstream said the account a request of the session ran on reached its plan limit
   * (`markLimited`: cools until the reset, else 5 minutes) or holds a dead credential (`markNeedsSignIn`). The proxy
   * is authoritative for proxied sessions (Pitfall 4), so this is the server-side `onAccountLimited`: it locks the
   * session and acts only while the session still runs on `accountId` (a concurrent request may have moved it already;
   * the account is then left as that request left it). With `move`, `ensureAccount` then switches the session exactly
   * as a dispatch would (the `account.switched` line on `ws:<id>`, `account_pool.switched` audit, reason `limit` or
   * `unavailable`) and the answer is the account to re-send to (the session's current one when it had already moved),
   * or why none can serve. No prompt is re-queued: the CLI never saw a failure, or saw it and retries on its own.
   */
  limited(tx: Tx, input: ProxyLimitedInput): Promise<ProxyEnsureResult>;
}

/** One checked out prompt owns a turn. A joining steer is not another payer.
 * Pre-upgrade prompts without a snapshot are valid only when they are unambiguous.
 */
async function executionOf(
  tx: Tx,
  s: Pick<SessionRow, "id" | "runtime" | "createdBy" | "model" | "deviceId">,
) {
  const rows = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        inArray(workPrompts.status, ["dispatched", "running"]),
        isNull(workPrompts.steeredInto),
      ),
    )
    .limit(2);
  if (rows.length > 1) return null;
  const p = rows[0];
  if (!p) {
    // Startup traffic is owned by the session creator. An expired dispatch grant
    // cannot revert to startup when the CLI sends a late generating request.
    const [ended] = await tx
      .select({ id: workPrompts.id })
      .from(workPrompts)
      .where(and(eq(workPrompts.workSessionId, s.id), isNotNull(workPrompts.executionGrant)))
      .limit(1);
    return ended ? null : { id: s.id, payerId: s.createdBy, model: executionModel(s.model) };
  }
  const g = p.executionGrant;
  if (!g) return { id: p.id, payerId: p.authorUserId, model: executionModel(s.model) };
  if (!matchesExecution(s, p, g) || g.authority !== "proxy") return null;
  return { id: g.id, payerId: g.payerId, model: g.model };
}
export async function requesterOf(tx: Tx, sessionId: string): Promise<string | null> {
  const [session] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
  if (!session) return null;
  return (await executionOf(tx, session))?.payerId ?? null;
}

const SESSION_NOT_ACTIVE = "This session is no longer active.";

/** The sentence a proxied request gets when its session moved to the device's own login (D-11). */
export const MOVED_TO_DEVICE_LOGIN =
  "The pool account is no longer available for this session; its next turn runs on this device's own sign-in.";

export function createModelProxySessionPort(
  svc: Pick<WorkSessionService, "lock" | "ensureAccount"> & Partial<Pick<WorkSessionService, "folderActive">>,
  pool: AccountPoolPort,
  ports: PoolHealthPorts,
): ModelProxySessionPort {
  /**
   * The one account rule on a LOCKED session, restricted to what the proxy can serve (review WR-04): the account it
   * runs on now, or why none can serve it. Never switches to a device's own slot or login: when nothing the proxy can
   * serve is left, the session keeps its account and the answer is the no-account sentence.
   */
  const ensureOn = async (tx: Tx, s: SessionRow): Promise<ProxyEnsureResult> => {
    const check = await svc.ensureAccount(tx, s, { proxyOnly: true });
    if (!check.ok) return { none: true, message: check.message };
    if (check.account === null) return { none: true, message: MOVED_TO_DEVICE_LOGIN };
    if (check.account === undefined || check.account.kind !== "proxy") {
      return { none: true, message: noAccountSentence(null) };
    }
    const row = await pool.get(tx, check.account.accountId);
    if (!row) return { none: true, message: noAccountSentence(null) };
    return { row };
  };

  return {
    async resolve(tx, claims) {
      if (claims.use !== "session") return null;
      const [row] = await tx
        .select({
          id: workSessions.id,
          status: workSessions.status,
          deviceId: workSessions.deviceId,
          runtime: workSessions.runtime,
          createdBy: workSessions.createdBy,
          model: workSessions.model,
          epoch: workSessions.proxyEpoch,
          poolAccountId: workSessions.poolAccountId,
          folderPreparationId: workSessions.folderPreparationId,
          modelProxy: devices.modelProxyVersion,
        })
        .from(workSessions)
        .innerJoin(devices, eq(devices.id, workSessions.deviceId))
        .where(eq(workSessions.id, claims.sub))
        .limit(1);
      if (
        !row ||
        !ACTIVE_STATES.includes(row.status) ||
        (row.epoch ?? null) !== (claims.epoch ?? null) ||
        (claims.owner !== undefined && claims.owner !== row.createdBy) ||
        row.deviceId !== claims.dev ||
        row.runtime !== claims.rt ||
        row.poolAccountId === null ||
        row.modelProxy === null
      ) {
        return null;
      }
      if (row.folderPreparationId) {
        const session = await svc.lock(tx, row.id);
        if (
          !session ||
          session.poolAccountId !== row.poolAccountId ||
          !(await svc.folderActive?.(tx, session))
        )
          return null;
      }
      const execution = await executionOf(tx, row);
      if (!execution) return null;
      const provider = POOL_PROVIDER_OF_RUNTIME[row.runtime];
      const account = await pool.get(tx, row.poolAccountId);
      const { scope } = await pool.policy(tx, provider);
      const usable =
        account !== null &&
        account.provider === provider &&
        storedSessionAccount(account, { modelProxy: true })?.kind === "proxy" &&
        usableFor(account, {
          deviceId: row.deviceId,
          consumer: "work_zone",
          scope,
          modelProxy: true,
          now: new Date(),
        });
      return {
        sessionId: row.id,
        deviceId: row.deviceId,
        runtime: row.runtime,
        createdBy: row.createdBy,
        requesterUserId: execution.payerId,
        execution,
        poolAccountId: row.poolAccountId,
        account,
        usable,
      };
    },

    async ensure(tx, sessionId) {
      const s = await svc.lock(tx, sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) return { none: true, message: SESSION_NOT_ACTIVE };
      return ensureOn(tx, s);
    },

    requesterOf,

    async limited(tx, input) {
      const s = await svc.lock(tx, input.sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) return { none: true, message: SESSION_NOT_ACTIVE };
      if (s.poolAccountId === input.accountId) {
        const account = await pool.get(tx, input.accountId);
        if (account && account.provider === POOL_PROVIDER_OF_RUNTIME[s.runtime]) {
          const report = { account, now: input.now, deviceId: s.deviceId, sessionId: s.id };
          if (input.verdict.kind === "auth_failed") {
            await markNeedsSignIn(tx, ports, report);
          } else {
            await markLimited(tx, ports, {
              ...report,
              reason: input.verdict.reason,
              resetsAt: input.verdict.resetsAt,
            });
          }
        }
      }
      if (!input.move) return { none: true, message: noAccountSentence(null) };
      return ensureOn(tx, s);
    },
  };
}
