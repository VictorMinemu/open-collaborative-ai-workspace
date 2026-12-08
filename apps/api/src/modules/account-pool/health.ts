import type { PoolCredentialReason } from "@ocw/contracts";
import { accountPoolAccounts, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { PoolHealthEvents } from "../../lib/pool-health-events";
import type { AuditService } from "../audit";
import type { RealtimeService } from "../realtime";
import { announcePoolAlert } from "./alerts";
import type { PoolAccountRow } from "./store";

/**
 * The one writer of a pool account's credential health (07.13.1.1.1, D-07, D-08; ADR-0048): the state, why it needs
 * a new sign-in, the credential's expiry, the last refresh and the count of transient refresh failures. A state change
 * is audited `account_pool.account_updated` and announced once to the organization's admins (`alerts.ts`); a call
 * that changes nothing writes and announces nothing. Runs in the caller's tenant transaction (RLS: another
 * organization's row is not there, so nothing is written). Audit rows and alerts carry ids, labels, states, reasons
 * and the source only, never a token or an e-mail.
 *
 * `markNeedsSignIn` (limits.ts) keeps its own `account_pool.limited` audit for a Work Zone `auth_failed` report and
 * announces through the same `announcePoolAlert`.
 */

export interface PoolHealthPorts {
  audit: AuditService;
  realtime: RealtimeService;
  /**
   * 07.18.1 review pool WR-01: told of every state change (and cooldown) inside its transaction, so the organization's
   * proxy devices hear a fresh `account.sources` once it commits. `core` carries it; absent = nobody listens.
   */
  poolHealth?: PoolHealthEvents | undefined;
}

/** Who reported the change (audited as `source`). */
export type CredentialHealthSource =
  | "admin"
  | "device"
  | "work_zone"
  | "openclaw_cell"
  | "expiry"
  /** 07.18.1 (D-03): the server's own refresh of a server-held ChatGPT account (`server-chatgpt.ts`). */
  | "server";

export interface CredentialHealthUpdate {
  state: "ok" | "needs_sign_in";
  /** Why it needs a sign-in (required with `needs_sign_in`; an account already marked keeps its first reason). */
  reason?: PoolCredentialReason | undefined;
  source: CredentialHealthSource;
  /** The credential's expiry as its holder reported it (undefined: unchanged). */
  expiresAt?: Date | null | undefined;
  /** A refresh that succeeded (undefined: unchanged). */
  refreshedAt?: Date | null | undefined;
  /** A new credential (a replaced token): the expiry warnings start again. */
  clearExpiryWarning?: boolean | undefined;
  /** The consecutive transient failures to store (`recordTransientFailure` only); otherwise `ok` resets them to 0. */
  refreshFailures?: number | undefined;
}

/** Audit attribution of a change (the device that reported it, the session it happened in). */
export interface CredentialHealthActor {
  deviceId?: string | null | undefined;
  sessionId?: string | null | undefined;
}

export interface CredentialHealthResult {
  /** Whether any column was written. */
  changed: boolean;
  /** Whether the state changed (audited and announced). */
  stateChanged: boolean;
}

type Patch = Partial<typeof accountPoolAccounts.$inferInsert>;

const sameInstant = (stored: string | null, next: Date | null) =>
  stored === null || next === null ? stored === next : new Date(stored).getTime() === next.getTime();

/**
 * Sets the account's credential health. `ok` clears the reason and the failure count; `needs_sign_in` takes the reason
 * (an account already marked keeps its first one). One UPDATE of the changed columns; on a state change one
 * `account_pool.account_updated` audit (`changed: ["credentialState"]`, the state, the reason and the source) and one
 * `account_pool.alert` (`needs_sign_in` or `resolved`) per admin. The in-memory row is updated like the database's.
 */
export async function setCredentialHealth(
  tx: Tx,
  ports: PoolHealthPorts,
  row: PoolAccountRow,
  next: CredentialHealthUpdate,
  actor: CredentialHealthActor = {},
): Promise<CredentialHealthResult> {
  if (next.state === "needs_sign_in" && next.reason === undefined) {
    throw new Error("a credential that needs a sign-in needs a reason");
  }
  const patch: Patch = {};
  const stateChanged = row.credentialState !== next.state;
  if (stateChanged) patch.credentialState = next.state;
  const reason: PoolCredentialReason | null =
    next.state === "ok" ? null : stateChanged ? next.reason! : (row.needsSignInReason ?? next.reason!);
  if (reason !== row.needsSignInReason) patch.needsSignInReason = reason;
  const failures = next.refreshFailures ?? (next.state === "ok" ? 0 : row.refreshFailures);
  if (failures !== row.refreshFailures) patch.refreshFailures = failures;
  if (next.expiresAt !== undefined && !sameInstant(row.credentialExpiresAt, next.expiresAt)) {
    patch.credentialExpiresAt = next.expiresAt?.toISOString() ?? null;
  }
  if (next.refreshedAt !== undefined && !sameInstant(row.lastRefreshAt, next.refreshedAt)) {
    patch.lastRefreshAt = next.refreshedAt?.toISOString() ?? null;
  }
  if (next.clearExpiryWarning && row.expiryWarnedDays !== null) patch.expiryWarnedDays = null;
  if (Object.keys(patch).length === 0) return { changed: false, stateChanged: false };

  const [updated] = await tx
    .update(accountPoolAccounts)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(and(eq(accountPoolAccounts.id, row.id), isNull(accountPoolAccounts.removedAt)))
    .returning();
  if (!updated) return { changed: false, stateChanged: false };
  Object.assign(row, updated);
  if (!stateChanged) return { changed: true, stateChanged: false };
  ports.poolHealth?.changed(tx);

  await ports.audit.record(tx, {
    action: "account_pool.account_updated",
    resourceType: "account_pool_account",
    resourceId: row.id,
    ...(actor.deviceId ? { deviceId: actor.deviceId } : {}),
    ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
    metadata: {
      provider: row.provider,
      kind: row.kind,
      label: row.label,
      changed: ["credentialState"],
      credentialState: next.state,
      reason,
      source: next.source,
    },
  });
  await announcePoolAlert(tx, ports.realtime, {
    accountId: row.id,
    provider: row.provider,
    reason: next.state === "ok" ? "resolved" : "needs_sign_in",
  });
  return { changed: true, stateChanged: true };
}

export interface TransientFailureInput {
  /** The expiry the holder reported with the failure, or null (unknown: the stored one decides). */
  reportedExpiresAt: Date | null;
  now: Date;
  source: CredentialHealthSource;
}

export interface TransientFailureResult {
  /** The consecutive transient failures after this one. */
  failures: number;
  /** Whether this failure turned the account into `needs_sign_in` (reason `refresh_failed`). */
  flipped: boolean;
}

/**
 * A refresh that failed for a reason that may pass (a network error, a provider outage, an unreachable token host, a
 * profile the cell left untouched after its circuit breaker; T-07.13.1.1.1-05-04): counted (`refresh_failures`, for
 * the record) and the reported expiry stored, but never turned into `needs_sign_in` (review HI-05). A transient result
 * says nothing about the credential: in OpenClaw 2026.9.7 a refresh that really failed leaves its failed fence, which
 * the cell reports as `needs_sign_in` / `fenced`, and a credential the provider refuses is reported by the turn that
 * renewed it (`auth_failed`). Counting alone once stranded a healthy account in "needs sign-in" after an outage. Any
 * success (`setCredentialHealth(ok)`) resets the count. `flipped` is always false (kept for the callers).
 */
export async function recordTransientFailure(
  tx: Tx,
  ports: PoolHealthPorts,
  row: PoolAccountRow,
  input: TransientFailureInput,
  actor: CredentialHealthActor = {},
): Promise<TransientFailureResult> {
  const failures = Math.min(row.refreshFailures + 1, 1000);
  // The state is the row's own: this never changes it (no audit, no alert), only the count and the expiry.
  await setCredentialHealth(
    tx,
    ports,
    row,
    {
      state: row.credentialState,
      reason: row.needsSignInReason ?? "refresh_failed",
      source: input.source,
      refreshFailures: failures,
      ...(input.reportedExpiresAt !== null ? { expiresAt: input.reportedExpiresAt } : {}),
    },
    actor,
  );
  return { failures, flipped: false };
}
