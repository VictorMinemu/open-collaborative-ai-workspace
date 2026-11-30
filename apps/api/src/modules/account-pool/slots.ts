import type { AccountsSyncFrame, CodexSlotReport } from "@ocw/contracts";
import { accountPoolAccounts, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { type PoolHealthPorts, setCredentialHealth } from "./health";
import { insertPoolAccount, type PoolAccountRow } from "./store";

/**
 * The Codex slots a device reports (Phase 07.18, D-02, D-09, PD-10, PD-11, E11, E13). `accounts.sync` is the device's
 * whole list (latest wins), matched by (device, slot id) among the live `device_slot` rows of the reporting device
 * only (the device comes from its link, never from the frame; the organization from the tenant: RLS).
 */

export interface SlotsSyncOptions {
  /**
   * Slots of a device sign-in still running (starting or pending): never created from the sync, the sign-in creates
   * its own row (enabled, origin admin) when it completes.
   */
  signingIn?: ReadonlySet<string>;
  now?: Date;
}

export interface SlotsSyncResult {
  created: string[];
  updated: string[];
  removed: string[];
}

/**
 * Applies a device's `accounts.sync` to its slot rows (E11: only the reporting device's live rows are ever read or
 * written, so a sync naming another device's slot ids only creates the reporting device's own rows; another
 * organization's rows are not there, RLS). Writes and audits only what really changed, so the same sync twice writes
 * nothing.
 *   - A reported slot with a row: credential state, plan and usage follow the report (`updateSlot`).
 *   - A reported slot without a row, signed in and not the slot of a running sign-in: a new `device_slot` account,
 *     `enabled = false`, `origin: device_cli`, audited `account_pool.slot_reported` (PD-11, E13): only an admin makes
 *     it usable. A slot that is not signed in is not an account yet (a sign-in still running, or a failed one the
 *     device removes). The device's `origin` field is never trusted: the API knows which slots it started.
 *   - A live row whose slot is no longer reported: removed (`removed_at`), audited `account_pool.account_removed` with
 *     reason `device_reported`; a session on it moves at its next dispatch (PD-06).
 */
export async function applySlotsSync(
  tx: Tx,
  ports: PoolHealthPorts,
  device: { deviceId: string },
  frame: AccountsSyncFrame,
  opts: SlotsSyncOptions = {},
): Promise<SlotsSyncResult> {
  const now = opts.now ?? new Date();
  const signingIn = opts.signingIn ?? new Set<string>();
  const rows = await tx
    .select()
    .from(accountPoolAccounts)
    .where(
      and(
        eq(accountPoolAccounts.kind, "device_slot"),
        eq(accountPoolAccounts.deviceId, device.deviceId),
        isNull(accountPoolAccounts.removedAt),
      ),
    )
    .for("update");
  const bySlot = new Map(rows.map((r) => [r.slotId, r]));
  const reported = new Map(frame.codexSlots.map((r) => [r.slotId, r]));
  const result: SlotsSyncResult = { created: [], updated: [], removed: [] };

  for (const report of reported.values()) {
    const row = bySlot.get(report.slotId);
    if (row) {
      if (await updateSlot(tx, ports, row, report, now)) result.updated.push(row.id);
      continue;
    }
    if (!report.signedIn || signingIn.has(report.slotId)) continue;
    const created = await reportSlot(tx, ports, device.deviceId, report, now);
    if (created) result.created.push(created);
  }

  for (const row of rows) {
    if (row.slotId !== null && reported.has(row.slotId)) continue;
    const at = now.toISOString();
    await tx
      .update(accountPoolAccounts)
      .set({ removedAt: at, updatedAt: at })
      .where(and(eq(accountPoolAccounts.id, row.id), isNull(accountPoolAccounts.removedAt)));
    await ports.audit.record(tx, {
      action: "account_pool.account_removed",
      resourceType: "account_pool_account",
      resourceId: row.id,
      deviceId: device.deviceId,
      metadata: {
        provider: row.provider,
        kind: row.kind,
        origin: row.origin,
        label: row.label,
        reason: "device_reported",
      },
    });
    result.removed.push(row.id);
  }
  return result;
}

/** A signed-in slot no admin started: a disabled pool account of this device (PD-11). Null when the pool is full. */
async function reportSlot(
  tx: Tx,
  ports: PoolHealthPorts,
  deviceId: string,
  report: CodexSlotReport,
  now: Date,
): Promise<string | null> {
  let row: PoolAccountRow;
  try {
    row = await insertPoolAccount(tx, ports.audit, {
      provider: "chatgpt",
      kind: "device_slot",
      label: report.label,
      origin: "device_cli",
      enabled: false,
      deviceId,
      slotId: report.slotId,
      planType: report.planType,
    });
  } catch (err) {
    // A full pool: the slot is reported again by the next sync, once an admin made room.
    if (err instanceof HttpError && err.code === "too_many_accounts") return null;
    throw err;
  }
  // The slot's own health as reported (07.13.1.1.1, D-07): it arrives disabled, so nobody is alerted.
  const initial: Partial<typeof accountPoolAccounts.$inferInsert> = {
    ...(report.usage !== null ? { usage: report.usage, usageAt: now.toISOString() } : {}),
    ...(report.lastRefreshAt ? { lastRefreshAt: report.lastRefreshAt } : {}),
    ...(report.auth === "needs_sign_in"
      ? { credentialState: "needs_sign_in" as const, needsSignInReason: "refresh_failed" as const }
      : {}),
  };
  if (Object.keys(initial).length > 0) {
    await tx.update(accountPoolAccounts).set(initial).where(eq(accountPoolAccounts.id, row.id));
  }
  await ports.audit.record(tx, {
    action: "account_pool.slot_reported",
    resourceType: "account_pool_account",
    resourceId: row.id,
    deviceId,
    metadata: {
      provider: "chatgpt",
      deviceId,
      slotId: report.slotId,
      label: report.label,
      origin: "device_cli",
      planType: report.planType,
    },
  });
  return row.id;
}

/**
 * The credential health a slot report means (07.13.1.1.1, D-07): the slot's own Codex answer (`auth`) wins over
 * `signedIn` (which only says its `auth.json` exists). `needs_sign_in` → `refresh_failed`; `ok` → ok; `unknown` (Codex
 * could not be asked: it may be a passing failure) → the state is left as it is, never `needs_sign_in`. A report
 * without `auth` (an older daemon) keeps the `signedIn` rule (`signed_out` when false). Null: the state stays.
 */
function slotHealth(
  report: CodexSlotReport,
): { state: "ok" } | { state: "needs_sign_in"; reason: "refresh_failed" | "signed_out" } | null {
  switch (report.auth) {
    case "ok":
      return { state: "ok" };
    case "needs_sign_in":
      return { state: "needs_sign_in", reason: "refresh_failed" };
    case "unknown":
      return null;
    default:
      return report.signedIn ? { state: "ok" } : { state: "needs_sign_in", reason: "signed_out" };
  }
}

/**
 * Credential health, plan and usage as reported; the label is never replaced by the device's (an admin's, or the
 * admin's rename of a reported one). The credential goes through the health writer (`setCredentialHealth`: a state
 * change is audited `account_pool.account_updated` with `source: device` and announced to the admins; the slot's
 * `lastRefreshAt` is stored); a plan change is audited `account_pool.account_updated` (`changed: ["planType"]`); a
 * usage reading alone is not (D-09: numbers only, never audited).
 */
async function updateSlot(
  tx: Tx,
  ports: PoolHealthPorts,
  row: PoolAccountRow,
  report: CodexSlotReport,
  now: Date,
): Promise<boolean> {
  const patch: Partial<typeof accountPoolAccounts.$inferInsert> = {};
  if (report.planType !== null && report.planType !== row.planType) patch.planType = report.planType;
  if (report.usage !== null && stable(report.usage) !== stable(row.usage)) {
    patch.usage = report.usage;
    patch.usageAt = now.toISOString();
  }
  let written = false;
  if (Object.keys(patch).length > 0) {
    await tx
      .update(accountPoolAccounts)
      .set({ ...patch, updatedAt: now.toISOString() })
      .where(eq(accountPoolAccounts.id, row.id));
    written = true;
    if (patch.planType) {
      await ports.audit.record(tx, {
        action: "account_pool.account_updated",
        resourceType: "account_pool_account",
        resourceId: row.id,
        deviceId: row.deviceId,
        metadata: {
          provider: row.provider,
          kind: row.kind,
          label: row.label,
          changed: ["planType"],
          source: "device",
          planType: patch.planType,
        },
      });
    }
  }
  let health = slotHealth(report);
  // Review HI-02: an `auth_failed` the server recorded (a session's provider refused the account) is never lifted by the
  // device's own view: the daemon's slot health never saw it, so its "ok" (or an older daemon's `signedIn`) would
  // revive a dead account and flip the admins' alert back and forth. Only a new sign-in (`device-sign-ins.ts`) lifts it.
  if (
    health?.state === "ok" &&
    row.credentialState === "needs_sign_in" &&
    row.needsSignInReason === "auth_failed"
  ) {
    health = null;
  }
  const refreshedAt = report.lastRefreshAt ? new Date(report.lastRefreshAt) : undefined;
  if (health !== null || refreshedAt !== undefined) {
    const next =
      health === null
        ? row.credentialState === "ok"
          ? ({ state: "ok", refreshFailures: row.refreshFailures } as const)
          : ({ state: "needs_sign_in", reason: row.needsSignInReason ?? "refresh_failed" } as const)
        : health;
    const res = await setCredentialHealth(
      tx,
      ports,
      row,
      { ...next, source: "device", ...(refreshedAt ? { refreshedAt } : {}) },
      { deviceId: row.deviceId },
    );
    if (res.changed) written = true;
  }
  return written;
}

/** JSON with sorted keys (jsonb reorders keys), so an unchanged snapshot compares equal. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
}
