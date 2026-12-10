import {
  composeNoticeTitle,
  EventTypes,
  POOL_KEEPALIVE,
  POOL_LIMITS,
  type PoolAlert,
  PoolAlertEvent,
  type PoolAlertList,
  ROLE_PERMISSIONS,
} from "@ocw/contracts";
import { accountPoolAccounts, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createNoticeWriter } from "../../lib/notices";
import type { RealtimeService } from "../realtime";
import { credentialExpiry, listPoolAccounts } from "./store";

/**
 * Admin alerts about pool accounts (07.13.1.1.1, D-07, D-08): who is told, how, and what the banner lists. An alert is
 * a durable `account_pool.alert` on each admin's `user:` stream (ids and the reason only, never a token, a label or an
 * e-mail) plus `GET /account-pool/alerts`, computed from the accounts' state so it is never lost or duplicated. The
 * chat inbox is message-anchored by design and is not used.
 */

const DAY_MS = 86_400_000;
/** A Claude token shows in the banner this long before it expires (the first expiry warning). */
const EXPIRES_SOON_MS = Math.max(...POOL_KEEPALIVE.expiryWarnDays) * DAY_MS;

/**
 * The organization's members who may act on the pool: active (not deactivated) members whose role grants
 * `provider.manage`, read in the caller's tenant transaction (RLS and the explicit organization filter: never another
 * organization's people), in ascending id order (the `user:` stream lock order every fan-out follows).
 */
export async function poolAlertRecipients(tx: Tx): Promise<string[]> {
  const roles = (Object.keys(ROLE_PERMISSIONS) as (keyof typeof ROLE_PERMISSIONS)[]).filter((role) =>
    ROLE_PERMISSIONS[role].includes("provider.manage"),
  );
  const members = await tx
    .select({ userId: orgMembers.userId, role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.organizationId, tenantOf(tx).organizationId), isNull(orgMembers.deactivatedAt)));
  return members
    .filter((m) => roles.includes(m.role))
    .map((m) => m.userId)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Tells every recipient once: one durable `account_pool.alert` per admin on `user:<id>`, in ascending id order, in the
 * caller's transaction (so it commits with the change it announces). The payload is parsed with the strict contract.
 *
 * 07.24 (D-06): an account that needs a new sign-in, and a Claude setup token at its 30- and 7-day warnings, also leave
 * each of the same admins one `system` notice in this transaction (`poolNotices`).
 */
export async function announcePoolAlert(
  tx: Tx,
  realtime: RealtimeService,
  event: PoolAlertEvent,
): Promise<void> {
  const payload = PoolAlertEvent.parse(event);
  const recipients = await poolAlertRecipients(tx);
  for (const userId of recipients) {
    await realtime.appendEvent(tx, `user:${userId}`, EventTypes.accountPoolAlert, payload);
  }
  if (payload.reason === "needs_sign_in" || payload.reason === "expires_soon") {
    await poolNotices(tx, realtime, payload.accountId, payload.reason, recipients);
  }
}

/**
 * The pool admins' notices (07.24 D-06; T-0724-23-I, T-0724-23-D): one per recipient through the one writer, linking to
 * Settings › Account pool, with fixed sentences (the provider's name, never the account's label). Deduped per state
 * change and per threshold, so a repeated announcement (a retry, a second sweep) writes nothing new:
 * - `system.account_needs_sign_in`: `pool:<accountId>:sign_in:<updated_at in epoch ms>`, the instant the account
 *   turned `needs_sign_in` (every writer of that state stamps `updated_at`), so a later relapse is told again;
 * - `system.setup_token_expiring`: `pool:<accountId>:expiry:<days>:<expiry in epoch s>`, the warned threshold of this
 *   credential (a replaced token has a new expiry and warns again).
 */
async function poolNotices(
  tx: Tx,
  realtime: RealtimeService,
  accountId: string,
  reason: "needs_sign_in" | "expires_soon",
  recipients: readonly string[],
): Promise<void> {
  if (recipients.length === 0) return;
  const [row] = await tx
    .select({
      provider: accountPoolAccounts.provider,
      kind: accountPoolAccounts.kind,
      credentialExpiresAt: accountPoolAccounts.credentialExpiresAt,
      createdAt: accountPoolAccounts.createdAt,
      expiryWarnedDays: accountPoolAccounts.expiryWarnedDays,
      sinceMs: sql<string>`floor(extract(epoch from ${accountPoolAccounts.updatedAt}) * 1000)::bigint::text`,
    })
    .from(accountPoolAccounts)
    .where(eq(accountPoolAccounts.id, accountId))
    .limit(1);
  if (!row) return;
  let notice: {
    kind: "system.account_needs_sign_in" | "system.setup_token_expiring";
    title: string;
    key: string;
  };
  if (reason === "needs_sign_in") {
    notice = {
      kind: "system.account_needs_sign_in",
      title: composeNoticeTitle("system.account_needs_sign_in", { account: row.provider }),
      key: `pool:${accountId}:sign_in:${row.sinceMs}`,
    };
  } else {
    const days = row.expiryWarnedDays;
    const expiry = credentialExpiry(row);
    if (days === null || expiry === null) return;
    notice = {
      kind: "system.setup_token_expiring",
      title: composeNoticeTitle("system.setup_token_expiring", { days }),
      key: `pool:${accountId}:expiry:${days}:${Math.floor(expiry.getTime() / 1000)}`,
    };
  }
  const writer = createNoticeWriter({ realtime });
  for (const userId of recipients) {
    await writer.write(tx, {
      userId,
      kind: notice.kind,
      sourceRef: { type: "pool_account", id: accountId },
      title: notice.title,
      link: { kind: "account_pool" },
      dedupeKey: notice.key,
    });
  }
}

const ALERT_ORDER: Record<PoolAlert["reason"], number> = { needs_sign_in: 0, expired: 1, expires_soon: 2 };

/**
 * What admins must act on now (the Settings › Account pool banner): every live, enabled account that needs a new
 * sign-in (`since` = when it changed), and every live, enabled Claude token that expires within 30 days or has expired
 * (expiry = `credential_expires_at`, else `created_at` + 365 days; `since` = the expiry). Disabled and removed
 * accounts are out of the rotation and not listed. Needs-sign-in first, then expired, then expiring, soonest first.
 */
export async function listPoolAlerts(tx: Tx, now: Date): Promise<PoolAlertList> {
  const rows = (await listPoolAccounts(tx)).filter((r) => r.enabled);
  const alerts: PoolAlert[] = [];
  for (const row of rows) {
    const expiry = credentialExpiry(row);
    const base = {
      accountId: row.id,
      provider: row.provider,
      kind: row.kind,
      label: row.label,
      expiresAt: expiry?.toISOString() ?? null,
    };
    if (row.credentialState === "needs_sign_in") {
      alerts.push({
        ...base,
        reason: "needs_sign_in",
        needsSignInReason: row.needsSignInReason,
        since: new Date(row.updatedAt).toISOString(),
      });
      continue;
    }
    if (row.kind !== "token" || expiry === null) continue;
    const left = expiry.getTime() - now.getTime();
    if (left > EXPIRES_SOON_MS) continue;
    alerts.push({
      ...base,
      reason: left <= 0 ? "expired" : "expires_soon",
      needsSignInReason: null,
      since: expiry.toISOString(),
    });
  }
  alerts.sort((a, b) => ALERT_ORDER[a.reason] - ALERT_ORDER[b.reason] || a.since.localeCompare(b.since));
  return { alerts: alerts.slice(0, 2 * POOL_LIMITS.accountsPerProvider) };
}
