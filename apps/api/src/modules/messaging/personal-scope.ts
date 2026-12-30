import type {
  PersonalChatsPage,
  PersonalScopeAnswer,
  PersonalScopeMode,
  PersonalScopeRequest,
  PersonalSettingsPatch,
  PersonalWhatsAppStatus,
} from "@ocw/contracts";
import {
  messagingPersonal,
  messagingPersonalChats,
  messagingPersonalCursors,
  messagingPersonalDrafts,
  messagingPersonalMessages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, count, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { badRequest, conflict, HttpError } from "../../lib/errors";
import { moveOwnerWhatsAppCards } from "../agent-channel/whatsapp-card";
import type { Deps } from "./access";
import type { Link } from "./leases";
import type { Connections } from "./link-lifecycle";
import { listChatNames } from "./personal-read";
import { closePurgedSends, draftsToPurge } from "./personal-send";
import { personalAccess } from "./personal-state";
import type { PersonalRef } from "./personal-window";

// Phase 34 (D-02, D-03, PWA-03, PWA-04): what Alter reads, decided by the member alone. Every function here runs in the
// signed-in member's own transaction with their own link (the routes resolve it from the session), so the owner-only
// policies hold underneath. Removing a chat purges its stored text, drafts and cursors in the same transaction as the
// change; audits carry counts, field names and numbers or booleans only, never a chat name, an id in clear or text.

const chats = messagingPersonalChats;
/** The most chats one save may fetch history for (the worker scope frame's cap). */
const HISTORY_CAP = 500;
/** A link the worker can sync now: the history and the card follow only for those. */
const working = (l: Link) =>
  ["connected", "syncing", "paused"].includes(l.status) && !!l.verifiedAt && l.keyRevision > 0;

export type PersonalStatusOf = (tx: Tx, userId: string) => Promise<PersonalWhatsAppStatus>;

/** `GET /me/whatsapp/chats`: the owner's chat names, 50 a page; an empty page for a member without a link. */
export async function listChats(
  tx: Tx,
  l: Link | null,
  query: { q?: string; filter: "all" | "groups" | "people" | "chosen"; cursor?: string },
): Promise<PersonalChatsPage> {
  if (query.cursor !== undefined && !/^\d{1,6}$/.test(query.cursor))
    throw badRequest("This page is not available.", "invalid_cursor");
  if (!l) return { chats: [], total: 0, nextCursor: null };
  const page = await listChatNames(tx, {
    linkId: l.id,
    ...(query.q ? { q: query.q } : {}),
    filter: query.filter,
    cursor: query.cursor === undefined ? 0 : Number(query.cursor),
  });
  return {
    // `allowed` is the member's own choice (the stored list the picker ticks), the same in every filter and scope.
    chats: page.chats.map((c) => ({
      id: c.chatRef,
      name: c.name,
      group: c.group,
      lastAt: c.lastAt,
      allowed: c.chosen,
      suggested: c.suggested,
      hasMessages: c.hasMessages,
    })),
    total: page.total,
    nextCursor: page.nextCursor === null ? null : String(page.nextCursor),
  };
}

/** The settings row of the member's link, locked, at the revision they saw (409 otherwise). */
async function lockedSettings(tx: Tx, l: Link, expectedRevision: number) {
  const [p] = await tx
    .select()
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, l.id))
    .for("update");
  if (!p) throw conflict("Set up your WhatsApp first.", "not_linked");
  if (p.revision !== expectedRevision)
    throw conflict("Your WhatsApp settings changed. Reload and try again.", "changed");
  return p;
}

/** Whether a chat is readable under `mode` with the chosen flag `chosen` (SQL over `messaging_personal_chats`). */
function readable(mode: PersonalScopeMode, chosen: SQL): SQL {
  if (mode === "all") return sql`true`;
  if (mode === "none") return sql`false`;
  return chosen;
}
const listed = (ids: string[]) => (ids.length ? (inArray(chats.id, ids) as SQL) : sql`false`);

/**
 * `PUT /me/whatsapp/scope`. A dry run answers how many chats no longer allowed hold visible messages and changes
 * nothing. A save stores the mode and the chosen list, purges every chat no longer allowed (messages, drafts and
 * cursors), clears the agent's suggestions, marks history pending when chats were added, audits counts, moves the open
 * whatsapp card, and after commit pushes the scope to the worker and fetches history for the added chats.
 * Widening (adding a chat, switching to all, asking for suggestions) needs `personalAccess`; narrowing never does, so a
 * member can always withdraw.
 */
export async function saveScope(
  d: Deps,
  c: Connections,
  tx: Tx,
  l: Link,
  userId: string,
  body: PersonalScopeRequest,
  statusOf: PersonalStatusOf,
): Promise<PersonalScopeAnswer> {
  const { core } = d;
  const p = await lockedSettings(tx, l, body.expectedRevision);
  if (body.suggest && body.mode !== "chosen")
    throw badRequest("Suggestions need chosen chats.", "suggest_needs_chosen");
  const ids = [...new Set(body.chats.map((id) => id.toLowerCase()))];
  if (ids.length) {
    const [found] = await tx
      .select({ n: count() })
      .from(chats)
      .where(and(eq(chats.linkId, l.id), inArray(chats.id, ids)));
    if (Number(found?.n ?? 0) !== ids.length)
      throw badRequest("Some of these chats are not in your WhatsApp.", "unknown_chats");
  }
  const before = readable(p.scope, eq(chats.allowed, true) as SQL);
  const after = readable(body.mode, listed(ids));
  const ofLink = eq(chats.linkId, l.id);
  const [counts] = await tx
    .select({
      // Qualified by hand: a one-table select renders its columns unqualified, which the subquery would capture.
      withMessages: sql<number>`count(*) filter (where not (${after}) and exists (
        select 1 from app.messaging_personal_messages m where m.chat_id = messaging_personal_chats.id
          and m.link_id = messaging_personal_chats.link_id and m.expires_at > now() and m.revoked_at is null))`.mapWith(
        Number,
      ),
      removed: sql<number>`count(*) filter (where (${before}) and not (${after}))`.mapWith(Number),
    })
    .from(chats)
    .where(ofLink);
  const removedWithMessages = counts?.withMessages ?? 0;
  if (body.dryRun) return { removedWithMessages };

  const addedRows = await tx
    .select({ id: chats.id })
    .from(chats)
    .where(and(ofLink, after, sql`not (${before})`))
    .orderBy(sql`${chats.lastAt} desc nulls last`, desc(chats.id))
    .limit(HISTORY_CAP);
  const added = addedRows.map((r) => r.id);
  const widening = added.length > 0 || (body.mode === "all" && p.scope !== "all") || !!body.suggest;
  if (widening) {
    const access = await personalAccess(d, tx, userId);
    if (!access.ok)
      throw new HttpError(403, access.reason, "Personal WhatsApp is not available to you right now.");
  }

  // The chosen list, exactly as sent.
  await tx
    .update(chats)
    .set({ allowed: true, allowedAt: sql`now()` })
    .where(and(ofLink, listed(ids), eq(chats.allowed, false)));
  await tx
    .update(chats)
    .set({ allowed: false, allowedAt: null })
    .where(and(ofLink, eq(chats.allowed, true), ids.length ? sql`not (${listed(ids)})` : undefined));
  // Every chat no longer readable loses its stored text, drafts and cursors now (the chat's name stays for the picker).
  const gone = tx
    .select({ id: chats.id })
    .from(chats)
    .where(and(ofLink, sql`not (${after})`));
  await tx
    .delete(messagingPersonalMessages)
    .where(and(eq(messagingPersonalMessages.linkId, l.id), inArray(messagingPersonalMessages.chatId, gone)));
  const purged = await draftsToPurge(tx, l.id, inArray(messagingPersonalDrafts.chatId, gone));
  await tx
    .delete(messagingPersonalDrafts)
    .where(and(eq(messagingPersonalDrafts.linkId, l.id), inArray(messagingPersonalDrafts.chatId, gone)));
  // Their open send cards close now, in this transaction (not after the 60 minutes), and leave the pending cap.
  await closePurgedSends(tx, core, purged);
  await tx.delete(messagingPersonalCursors).where(inArray(messagingPersonalCursors.chatId, gone));
  await tx
    .update(messagingPersonal)
    .set({
      scope: body.mode,
      suggestRequested: !!body.suggest,
      suggested: null,
      ...(added.length ? { historyState: "pending" as const } : {}),
      revision: sql`${messagingPersonal.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(messagingPersonal.linkId, l.id));
  await core.audit.record(tx, {
    action: "messaging.personal_scope_changed",
    resourceType: "messaging_link",
    resourceId: l.id,
    metadata: { mode: body.mode, chats: ids.length, removed: counts?.removed ?? 0 },
  });

  const syncs = working(l);
  if (syncs) await moveOwnerWhatsAppCards(tx, core, userId, added.length ? "syncing" : "done");
  const ref: PersonalRef = { organizationId: tenantOf(tx).organizationId, linkId: l.id };
  tenantOf(tx).afterCommit(() => {
    // Not awaited: the history of the added chats takes as long as the paced pages do.
    void (async () => {
      await c.pushScope?.(ref);
      if (!syncs || !added.length || !c.fetchHistory) return;
      await c.fetchHistory(ref, added);
      await core.db.withTenant({ organizationId: ref.organizationId, userId }, (owner) =>
        moveOwnerWhatsAppCards(owner, core, userId, "done", new Set(["syncing"])),
      );
    })().catch((e) =>
      core.log.warn(
        { err: { name: (e as Error)?.name }, linkId: l.id },
        "personal WhatsApp scope push failed",
      ),
    );
  });
  return { removedWithMessages, status: await statusOf(tx, userId) };
}

/**
 * `PATCH /me/whatsapp/settings`: history, retention and sending after approval (D-02, D-03), at the revision the member
 * saw. History never exceeds retention: a history above the resulting retention is refused, and a retention lowered
 * without a history follows it down. A shorter retention moves every stored expiry in the same statement (the
 * `trim_personal` trigger); a longer one extends nothing. Turning sending off deletes nothing: pending send cards read
 * blocked by derivation. Widening (longer history or retention, sending on) needs `personalAccess`; narrowing never.
 * One audit with the changed field names and their new numbers or booleans.
 */
export async function saveSettings(
  d: Deps,
  tx: Tx,
  l: Link,
  userId: string,
  body: PersonalSettingsPatch,
  statusOf: PersonalStatusOf,
): Promise<PersonalWhatsAppStatus> {
  await applySettings(d, tx, l, userId, body);
  return statusOf(tx, userId);
}

/**
 * The switch's own change (`saveSettings` without the answer). ADR-0189: approving a send that turns sending on calls it
 * too, at the revision it reads under the same lock, so the change is the page's, with its checks and its audit.
 * `context` adds ids to that audit (the approval that asked). Returns whether anything changed.
 */
export async function applySettings(
  d: Deps,
  tx: Tx,
  l: Link,
  userId: string,
  body: PersonalSettingsPatch,
  context: Record<string, string> = {},
): Promise<boolean> {
  const p = await lockedSettings(tx, l, body.expectedRevision);
  const retentionDays = body.retentionDays ?? p.retentionDays;
  if (body.historyDays !== undefined && body.historyDays > retentionDays)
    throw badRequest("History cannot be longer than retention.", "history_over_retention");
  const historyDays = body.historyDays ?? Math.min(p.historyDays, retentionDays);
  const allowSend = body.allowSend ?? p.allowSend;
  // ADR-0202 §4: sending by words is its own switch that only lives with sending; sending off turns it off too.
  const sendByWords = allowSend && (body.sendByWords ?? p.sendByWords);
  if (body.sendByWords && !allowSend)
    throw badRequest("Turn sending on before sending when you ask.", "sending_off");
  const next = { historyDays, retentionDays, allowSend, sendByWords };
  const fields = (["historyDays", "retentionDays", "allowSend", "sendByWords"] as const).filter(
    (k) => next[k] !== p[k],
  );
  if (!fields.length) return false;
  const widening =
    historyDays > p.historyDays ||
    retentionDays > p.retentionDays ||
    (allowSend && !p.allowSend) ||
    (sendByWords && !p.sendByWords);
  if (widening) {
    const access = await personalAccess(d, tx, userId);
    if (!access.ok)
      throw new HttpError(403, access.reason, "Personal WhatsApp is not available to you right now.");
  }
  await tx
    .update(messagingPersonal)
    .set({
      ...next,
      ...(sendByWords !== p.sendByWords ? { sendByWordsAt: sql`now()` } : {}),
      revision: sql`${messagingPersonal.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(messagingPersonal.linkId, l.id));
  await d.core.audit.record(tx, {
    action: "messaging.personal_settings_changed",
    resourceType: "messaging_link",
    resourceId: l.id,
    metadata: { ...context, fields, ...Object.fromEntries(fields.map((k) => [k, next[k]])) },
  });
  return true;
}

/** The settings revision a change made now would expect (read under the settings row's lock). */
export async function settingsRevision(tx: Tx, l: Link): Promise<number | null> {
  const [p] = await tx
    .select({ revision: messagingPersonal.revision })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, l.id))
    .for("update");
  return p?.revision ?? null;
}
