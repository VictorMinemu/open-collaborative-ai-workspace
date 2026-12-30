import {
  type PersonalAccessReason,
  PersonalAttention,
  type PersonalLinkView,
  type PersonalWhatsAppStatus,
} from "@ocw/contracts";
import {
  messagingLinks,
  messagingOrgSettings,
  messagingPersonal,
  messagingPersonalChats,
  orgMembers,
  type Tx,
} from "@ocw/db";
import { and, count, eq, isNull } from "drizzle-orm";
import type { Deps } from "./access";
import type { Link } from "./leases";

// Phase 34 (D-01, D-06). Who may use personal WhatsApp, and the member's own link. The owner is always the signed-in
// member (or, for the controller, the link's owner): nothing here takes a link id from a client.

export type PersonalAccess = { ok: true } | { ok: false; reason: PersonalAccessReason };

/** The organization switch (off when the row is missing). Tenant-wide row, readable by every member. */
export async function personalSwitch(tx: Tx) {
  const [row] = await tx.select().from(messagingOrgSettings).limit(1);
  return { enabled: !!row?.personalWhatsapp, revision: row?.revision ?? 1 };
}

/**
 * Whether `userId` may use personal WhatsApp now: an active member of the transaction's organization, the
 * organization switch on, and the resolver allows `messaging.personal` (a module-access deny or the Bots switch takes
 * it away). Checked on every link, pairing and lease decision.
 */
export async function personalAccess(d: Deps, tx: Tx, userId: string): Promise<PersonalAccess> {
  const [member] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)));
  if (!member) return { ok: false, reason: "not_member" };
  if (!(await personalSwitch(tx)).enabled) return { ok: false, reason: "not_enabled" };
  if (!(await d.perms.decide(tx, { kind: "user", userId }, "messaging.personal")).allowed)
    return { ok: false, reason: "not_allowed" };
  return { ok: true };
}

/** The controller's check on a personal link: its shape, the owner's own risk decision and `personalAccess`. */
export async function personalLinkAllowed(d: Deps, tx: Tx, l: Link) {
  if (l.mode !== "personal" || !l.ownerUserId || l.riskBy !== l.ownerUserId || l.provider !== "whatsapp")
    return false;
  return (await personalAccess(d, tx, l.ownerUserId)).ok;
}

/** The member's own personal link (row lock when `lock`), or null. Run as the member: RLS hides everyone else's. */
export async function loadPersonalLink(tx: Tx, userId: string, lock = false) {
  const query = tx
    .select()
    .from(messagingLinks)
    .where(and(eq(messagingLinks.ownerUserId, userId), eq(messagingLinks.mode, "personal")));
  const [link] = lock ? await query.for("update") : await query;
  return link ?? null;
}

function attentionOf(l: Link) {
  if (l.status !== "attention") return null;
  const parsed = PersonalAttention.safeParse(l.reason);
  return parsed.success ? parsed.data : "lost";
}

/** The member's view of their own link. Must run as the owner (the personal tables are owner-only). */
export async function personalLinkView(tx: Tx, l: Link): Promise<PersonalLinkView | null> {
  const [p] = await tx.select().from(messagingPersonal).where(eq(messagingPersonal.linkId, l.id));
  if (!p) return null;
  const [chosen] = await tx
    .select({ n: count() })
    .from(messagingPersonalChats)
    .where(and(eq(messagingPersonalChats.linkId, l.id), eq(messagingPersonalChats.allowed, true)));
  return {
    id: l.id,
    status: l.status,
    attention: attentionOf(l),
    masked: l.masked,
    lastSyncAt: p.lastSyncAt ? new Date(p.lastSyncAt).toISOString() : null,
    scope: p.scope,
    suggest: p.suggestRequested,
    historyDays: p.historyDays,
    retentionDays: p.retentionDays,
    allowSend: p.allowSend,
    sendByWords: p.allowSend && p.sendByWords,
    chosenCount: Number(chosen?.n ?? 0),
    historyState: p.historyState,
    revision: l.revision,
    settingsRevision: p.revision,
  };
}

/** `GET /me/whatsapp` for `userId`, in the member's own transaction. */
export async function personalStatus(
  d: Deps,
  tx: Tx,
  userId: string,
  available: boolean,
): Promise<PersonalWhatsAppStatus> {
  const [{ enabled }, access, link] = [
    await personalSwitch(tx),
    await personalAccess(d, tx, userId),
    await loadPersonalLink(tx, userId),
  ];
  return {
    enabled,
    allowed: access.ok,
    available,
    link: link ? await personalLinkView(tx, link) : null,
  };
}

/** The job that opens a sync window for one personal link (its worker is registered by the controller, plan 10). */
export const PERSONAL_SYNC_JOB = "messaging.personal.sync" as const;
/** Phase 34-12: `read` = an agent read the link while its last sync was older than two minutes. */
export type PersonalSyncReason = "linked" | "history" | "scope" | "follow_up" | "read";

/** Enqueues a sync of one personal link in `tx` (ids and a reason only; nothing about chats or text). */
export async function requestPersonalSync(
  d: Deps,
  tx: Tx,
  job: { organizationId: string; linkId: string; reason: PersonalSyncReason },
) {
  await d.core.jobs.sendInTx(tx, PERSONAL_SYNC_JOB, job, {
    singletonKey: `${job.linkId}:${job.reason}`,
    singletonSeconds: 60,
  });
}
