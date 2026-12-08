import { type ModelProxyTokenClaims, POOL_PROVIDER_OF_RUNTIME, type RuntimeId } from "@ocw/contracts";
import { devices, type Tx, workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import {
  type AccountPoolPort,
  noAccountSentence,
  type PoolAccountRow,
  storedSessionAccount,
  usableFor,
} from "../account-pool";
import type { WorkSessionService } from "./service";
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
  /** The session's owner (usage attribution, plan 13). */
  createdBy: string;
  poolAccountId: string;
  account: PoolAccountRow | null;
  usable: boolean;
}

/** `ensure`'s answer: the account the session runs on now, or why none can serve it (a sentence for the CLI). */
export type ProxyEnsureResult = { row: PoolAccountRow } | { none: true; message: string };

/**
 * The work-session side of the model proxy (07.18.1, D-05, D-09, D-11; ADR-0055). The proxy calls these inside its own
 * short tenant transaction (`withTenant({ organizationId: claims.org, userId: null })`), commits, and only then makes
 * the upstream call: no transaction is ever held across a stream.
 *
 * - `resolve` reads (no lock, no write) so parallel requests of one session stay concurrent; null = the credential no
 *   longer names a live pool session of its device and runtime (refused with the provider's auth error).
 * - `ensure` runs only when the sticky account cannot serve: it locks the session and calls the work-session service's
 *   own `ensureAccount` (one rule with the dispatch path), so a switch writes the row, the `account.switched` line on
 *   `ws:<id>` and the `account_pool.switched` audit row exactly as a turn's dispatch would. A switch to the device's own
 *   login (fallback, D-11) is committed and answered as "none": that CLI is configured for the proxy until the next
 *   prompt frame relaunches it on its login.
 *
 * Plan 16 extends this port (renewal and limit reporting); keep each member's contract as documented here.
 */
export interface ModelProxySessionPort {
  resolve(tx: Tx, claims: ModelProxyTokenClaims): Promise<ProxySession | null>;
  ensure(tx: Tx, sessionId: string): Promise<ProxyEnsureResult>;
}

/** The sentence a proxied request gets when its session moved to the device's own login (D-11). */
export const MOVED_TO_DEVICE_LOGIN =
  "The pool account is no longer available for this session; its next turn runs on this device's own sign-in.";

export function createModelProxySessionPort(
  svc: Pick<WorkSessionService, "lock" | "ensureAccount">,
  pool: AccountPoolPort,
): ModelProxySessionPort {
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
          poolAccountId: workSessions.poolAccountId,
          modelProxy: devices.modelProxyVersion,
        })
        .from(workSessions)
        .innerJoin(devices, eq(devices.id, workSessions.deviceId))
        .where(eq(workSessions.id, claims.sub))
        .limit(1);
      if (
        !row ||
        !ACTIVE_STATES.includes(row.status) ||
        row.deviceId !== claims.dev ||
        row.runtime !== claims.rt ||
        row.poolAccountId === null ||
        row.modelProxy === null
      ) {
        return null;
      }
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
        poolAccountId: row.poolAccountId,
        account,
        usable,
      };
    },

    async ensure(tx, sessionId) {
      const s = await svc.lock(tx, sessionId);
      if (!s || !ACTIVE_STATES.includes(s.status)) {
        return { none: true, message: "This session is no longer active." };
      }
      const check = await svc.ensureAccount(tx, s);
      if (!check.ok) return { none: true, message: check.message };
      if (check.account === null) return { none: true, message: MOVED_TO_DEVICE_LOGIN };
      if (check.account === undefined || check.account.kind !== "proxy") {
        return { none: true, message: noAccountSentence(null) };
      }
      const row = await pool.get(tx, check.account.accountId);
      if (!row) return { none: true, message: noAccountSentence(null) };
      return { row };
    },
  };
}
