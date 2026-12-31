import {
  isWhatsAppAddressLike,
  type MessagingFrame,
  PersonalAnchor,
  type PersonalChat,
  PersonalJid,
  type PersonalNameSource,
  type PersonalScope,
  type PersonalText,
} from "@ocw/contracts";
import {
  messagingOrgSettings,
  messagingPersonal,
  messagingPersonalChats,
  messagingPersonalMessages,
  orgMembers,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { opaque, openRecord, putRecord } from "./credentials";
import { type Lease, type Link, lockLease } from "./leases";

// Phase 34 (D-01, D-02, D-06). A member's own WhatsApp reaches the personal tables only here, in a transaction AS THE
// OWNER (the owner-only policies then apply; the controller's user-less transaction sees none of these rows). The
// stored allowlist is re-checked on every message: a worker bug cannot widen what is kept. Logs carry counts only.

const DAY = 86_400_000;
type Owned = Link & { ownerUserId: string };
function owned(l: Link): Owned {
  if (l.mode !== "personal" || !l.ownerUserId || l.provider !== "whatsapp")
    throw new Error("Not a personal link");
  return l as Owned;
}
/**
 * A chat or sender name as it may be stored (ADR-0145 §5: no phone number or WhatsApp address in plain text). The
 * remote party chooses these names, and an unsaved contact often shows its number, so a name the tool contract would
 * refuse (a JID, or seven or more digits after normalization) is stored as NULL; the read model then shows "Chat".
 */
export function storedName(name: string | null | undefined): string | null {
  return name && !isWhatsAppAddressLike(name) ? name : null;
}
function asOwner(l: { organizationId: string; ownerUserId: string }) {
  return { organizationId: l.organizationId, userId: l.ownerUserId };
}
export function personalChatHandle(core: Core, linkId: string, jid: string) {
  return opaque(core, "personal-chat", linkId, jid);
}
function addressBinding(l: Link, handle: string) {
  // Like the org inbox: the address survives a transport key rotation; unlink destroys it separately.
  return {
    organizationId: l.organizationId,
    linkId: l.id,
    provider: l.provider,
    generation: 0,
    kind: "address",
    handle,
  };
}
/** ADR-0190: the sealed newest-message key of one chat, bound to the chat like its address. */
export function anchorBinding(l: Pick<Link, "organizationId" | "id" | "provider">, handle: string) {
  return {
    organizationId: l.organizationId,
    linkId: l.id,
    provider: l.provider,
    generation: 0,
    kind: "anchor",
    handle,
  };
}
const StoredAnchor = PersonalAnchor.omit({ chat: true });
export type StoredAnchor = { id: string; fromMe: boolean; at: number };
/** A chat's stored newest-message key, or null when it has none or it cannot be opened. */
export async function openAnchor(
  tx: Tx,
  core: Core,
  l: Pick<Link, "organizationId" | "id" | "provider">,
  row: { handle: string; anchorId: string | null },
): Promise<StoredAnchor | null> {
  if (!row.anchorId) return null;
  try {
    return StoredAnchor.parse(
      JSON.parse(await openRecord(tx, core, anchorBinding(l, row.handle), row.anchorId)),
    );
  } catch {
    return null;
  }
}

/**
 * The personal-mode preconditions the controller checks with every lease decision: the owner is still an active
 * member, the owner may still use `messaging.personal` (a module-access deny or the Bots switch takes it away), the
 * organization switch is on and the owner is the one who accepted the risk. Read user-less (tenant only).
 */
export async function personalAllowed(tx: Tx, perms: PermissionService, l: Link) {
  if (l.mode !== "personal" || !l.ownerUserId || l.riskBy !== l.ownerUserId || l.provider !== "whatsapp")
    return false;
  const [member] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, l.ownerUserId), isNull(orgMembers.deactivatedAt)));
  if (!member) return false;
  if (!(await perms.decide(tx, { kind: "user", userId: l.ownerUserId }, "messaging.personal")).allowed)
    return false;
  const [settings] = await tx
    .select({ on: messagingOrgSettings.personalWhatsapp })
    .from(messagingOrgSettings)
    .where(eq(messagingOrgSettings.organizationId, l.organizationId));
  return !!settings?.on;
}

async function settingsOf(tx: Tx, l: Owned) {
  const [row] = await tx.select().from(messagingPersonal).where(eq(messagingPersonal.linkId, l.id));
  return row;
}

/** What the worker may forward: the stored scope, with the allowed chats' ids opened from their seals. */
export async function loadPersonalScope(core: Core, link: Link): Promise<PersonalScope> {
  const l = owned(link);
  return core.db.withTenant(asOwner(l), async (tx) => {
    const p = await settingsOf(tx, l);
    if (!p || p.scope === "none") return { mode: "none", chats: [], since: Date.now() };
    const since = Math.max(0, Date.now() - p.historyDays * DAY);
    if (p.scope === "all") return { mode: "all", chats: [], since };
    const rows = await tx
      .select({ handle: messagingPersonalChats.handle, addressId: messagingPersonalChats.addressId })
      .from(messagingPersonalChats)
      .where(and(eq(messagingPersonalChats.linkId, l.id), eq(messagingPersonalChats.allowed, true)))
      .limit(500);
    const chats: string[] = [];
    for (const row of rows) {
      if (!row.addressId) continue;
      const jid = PersonalJid.safeParse(
        await openRecord(tx, core, addressBinding(l, row.handle), row.addressId).catch(() => null),
      );
      if (jid.success) chats.push(jid.data);
    }
    return { mode: "chosen", chats, since };
  });
}

/**
 * ADR-0201: whether this link's chats were never chosen, so the worker holds live messages in memory until the first
 * choice. Read from the settings row alone: the first revision (no choice, settings change or relink yet), scope
 * `chosen`, and no allowed chat. Anything else ends it for good, so a later session never holds again.
 */
export async function personalHoldsLive(core: Core, link: Link) {
  const l = owned(link);
  return core.db.withTenant(asOwner(l), async (tx) => {
    const p = await settingsOf(tx, l);
    if (p?.revision !== 1 || p.scope !== "chosen") return false;
    const [allowed] = await tx
      .select({ id: messagingPersonalChats.id })
      .from(messagingPersonalChats)
      .where(and(eq(messagingPersonalChats.linkId, l.id), eq(messagingPersonalChats.allowed, true)))
      .limit(1);
    return !allowed;
  });
}

/**
 * Whether the worker must ask WhatsApp for the names (ADR-0180): this link never got the name of one of the member's
 * contacts. Chats first seen in live traffic do not count (they carry at most the name the other person chose), and
 * neither do groups: their subjects come from WhatsApp's server, the contacts only with the key the member's phone
 * shares, which may come much later (ADR-0190). Each window asks again until one contact's name arrived.
 */
export async function personalNamesMissing(core: Core, link: Link) {
  const l = owned(link);
  return core.db.withTenant(asOwner(l), async (tx) => {
    const [named] = await tx
      .select({ id: messagingPersonalChats.id })
      .from(messagingPersonalChats)
      .where(and(eq(messagingPersonalChats.linkId, l.id), eq(messagingPersonalChats.nameSource, "contact")))
      .limit(1);
    return !named;
  });
}

type ChatRow = typeof messagingPersonalChats.$inferSelect;
async function chatsByHandle(tx: Tx, l: Owned, handles: string[]) {
  if (!handles.length) return new Map<string, ChatRow>();
  const rows = await tx
    .select()
    .from(messagingPersonalChats)
    .where(and(eq(messagingPersonalChats.linkId, l.id), inArray(messagingPersonalChats.handle, handles)));
  return new Map(rows.map((r) => [r.handle, r]));
}
async function createChat(
  tx: Tx,
  core: Core,
  l: Owned,
  handle: string,
  chat: {
    jid: string;
    group: boolean;
    name: string | null;
    nameSource?: PersonalNameSource | null;
    lastAt: number | null;
  },
) {
  const addressId = await putRecord(tx, core, addressBinding(l, handle), chat.jid);
  const name = storedName(chat.name);
  const [row] = await tx
    .insert(messagingPersonalChats)
    .values({
      organizationId: l.organizationId,
      linkId: l.id,
      ownerUserId: l.ownerUserId,
      handle,
      addressId,
      isGroup: chat.group,
      name,
      nameSource: name ? (chat.nameSource ?? null) : null,
      lastAt: chat.lastAt ? new Date(chat.lastAt).toISOString() : null,
    })
    .onConflictDoNothing()
    .returning();
  if (row) return row;
  // A concurrent frame created it first: keep that row and drop this seal.
  await core.secrets.remove(tx, addressId);
  const [existing] = await tx
    .select()
    .from(messagingPersonalChats)
    .where(and(eq(messagingPersonalChats.linkId, l.id), eq(messagingPersonalChats.handle, handle)));
  if (!existing) throw new Error("Personal chat unavailable");
  return existing;
}
function later(a: string | null, b: number | null) {
  if (!b) return a;
  if (!a) return new Date(b).toISOString();
  return Date.parse(a) >= b ? a : new Date(b).toISOString();
}

async function ownerTx<T>(core: Core, lease: Lease, fn: (tx: Tx, l: Owned) => Promise<T>) {
  const [organizationId, linkId] = [lease.organizationId, lease.linkId];
  // The owner is read user-less (the link policy admits it), then every write runs as the owner.
  const owner = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const l = owned(await lockLease(tx, lease));
    return l.ownerUserId;
  });
  return core.db.withTenant({ organizationId, userId: owner }, async (tx) => {
    const l = owned(await lockLease(tx, lease));
    if (l.ownerUserId !== owner || l.id !== linkId) throw new Error("Personal link changed");
    return fn(tx, l);
  });
}

/**
 * The name a known chat keeps (34 security review, finding 1). A name the other person chose for themselves (`push`,
 * or a worker that does not say) only fills a chat without one: it never replaces a stored name, so nobody renames
 * themselves "Laura" to be shown as the member's Laura. The member's own contact name replaces it. A group's new
 * subject (set by any group member) replaces it too, but never silently: the name the member knew before stays in
 * `previousName` (the first one, over several renames) until a subject brings it back or the member sends to the
 * group with the change shown (`name_changed` on the send card). The source travels with the name to the send card.
 */
function nextName(row: ChatRow, chat: PersonalChat) {
  const incoming = storedName(chat.name);
  const kept = storedName(row.name);
  const theirs = !chat.nameSource || chat.nameSource === "push";
  if (!incoming || (theirs && kept)) return { name: kept, nameSource: kept ? row.nameSource : null };
  let previousName = row.previousName;
  if (chat.nameSource === "subject" && kept && incoming !== kept) previousName ??= kept;
  if (previousName === incoming) previousName = null;
  return { name: incoming, nameSource: chat.nameSource ?? null, previousName };
}

/** Chat names for the picker. Upserts names and last activity; never marks a chat as allowed. */
export async function ingestChats(core: Core, lease: Lease, items: PersonalChat[]) {
  const counts = await ownerTx(core, lease, async (tx, l) => {
    const handles = items.map((c) => personalChatHandle(core, l.id, c.jid));
    const known = await chatsByHandle(tx, l, handles);
    const now = Date.now();
    let created = 0,
      updated = 0;
    for (const [i, given] of items.entries()) {
      // A worker clock cannot place activity in the future (like the org inbox's clamp).
      const chat = { ...given, lastAt: given.lastAt === null ? null : Math.min(now, given.lastAt) };
      const handle = handles[i] as string;
      const row = known.get(handle);
      if (!row) {
        known.set(handle, await createChat(tx, core, l, handle, chat));
        created++;
        continue;
      }
      const addressId = row.addressId ?? (await putRecord(tx, core, addressBinding(l, handle), chat.jid));
      const [saved] = await tx
        .update(messagingPersonalChats)
        .set({
          ...nextName(row, chat),
          lastAt: later(row.lastAt, chat.lastAt),
          addressId,
        })
        .where(eq(messagingPersonalChats.id, row.id))
        .returning();
      if (saved) known.set(handle, saved);
      updated++;
    }
    return { created, updated };
  });
  core.log.debug({ ...counts }, "messaging.personal_chats");
  return counts;
}

/**
 * The author's handle for one message, and whether that author already deleted it. A group sender may come with a
 * phone id, a lid or both; only their HMAC handles reach the database. Messages without a sender (one-to-one chats,
 * the member's own) keep a NULL handle, where the unique key alone keeps a tombstone in place.
 */
async function resolveSender(
  tx: Tx,
  core: Core,
  l: Owned,
  chatId: string,
  providerKey: string,
  m: PersonalText,
): Promise<{ senderHandle: string | null; revoked: boolean }> {
  const ids = [m.participant, m.participantAlias].filter((j): j is string => !!j);
  const lid = ids.find((j) => j.endsWith("@lid"));
  const phone = ids.find((j) => !j.endsWith("@lid"));
  if (!lid && !phone) return { senderHandle: null, revoked: false };
  const sender = (jid: string | undefined) => (jid ? opaque(core, "personal-sender", l.id, jid) : null);
  const { rows } = await tx.execute<{ sender_handle: string; revoked: boolean }>(
    sql`select sender_handle, revoked from app.personal_sender(${l.id}::uuid, ${sender(phone)}::text,
      ${sender(lid)}::text, ${chatId}::uuid, ${providerKey}::text, ${m.fromMe}::boolean)`,
  );
  const [row] = rows;
  if (!row) throw new Error("Personal sender unavailable");
  return { senderHandle: row.sender_handle, revoked: row.revoked };
}

/**
 * Why the API did not store a personal item, as fixed words (counts only, in the window's audit): the scope is `none`;
 * under `chosen` the chat has no row (never announced, or known only under its other id: phone number or lid) or is not
 * allowed; a group message without its author; history older than the window; past retention; deleted before.
 */
export type IngestDrop =
  | "scope_none"
  | "no_chat"
  | "not_allowed"
  | "no_author"
  | "before_window"
  | "expired"
  | "revoked";
export type IngestCounts = {
  stored: number;
  changed: number;
  dropped: number;
  drops: Partial<Record<IngestDrop, number>>;
};

/**
 * Personal messages. Kept only when the stored scope is `all`, or `chosen` and the chat is allowed; dropped under
 * `none`. `add` stores once per provider id, `edit` replaces the text, `revoke` deletes it and leaves a tombstone so
 * a later copy (history, a replay) cannot bring it back (34-RESEARCH Pitfall 8). Edits and deletes count only from the
 * message's own author: the same `fromMe` and, in a group, the same sender handle. Timestamps never exceed now.
 */
export async function ingestPersonal(core: Core, lease: Lease, items: PersonalText[]): Promise<IngestCounts> {
  const counts = await ownerTx(core, lease, async (tx, l): Promise<IngestCounts> => {
    const p = await settingsOf(tx, l);
    if (!p || p.scope === "none")
      return {
        stored: 0,
        changed: 0,
        dropped: items.length,
        drops: items.length ? { scope_none: items.length } : {},
      };
    const handles = items.map((m) => personalChatHandle(core, l.id, m.chat));
    const chats = await chatsByHandle(tx, l, handles);
    const now = Date.now();
    let stored = 0,
      changed = 0,
      dropped = 0;
    const drops: Partial<Record<IngestDrop, number>> = {};
    const drop = (why: IngestDrop) => {
      drops[why] = (drops[why] ?? 0) + 1;
    };
    for (const [i, m] of items.entries()) {
      const handle = handles[i] as string;
      let chat = chats.get(handle);
      const group = m.chat.endsWith("@g.us");
      // IN-01: like the allowlist, the history window is re-checked here (a worker bug cannot widen what is kept).
      const beforeWindow = m.source === "history" && m.at < now - p.historyDays * DAY;
      const why: IngestDrop | null =
        p.scope === "chosen" && !chat
          ? "no_chat"
          : p.scope === "chosen" && !chat?.allowed
            ? "not_allowed"
            : group && !m.fromMe && !m.participant
              ? "no_author"
              : beforeWindow
                ? "before_window"
                : null;
      if (why) {
        dropped++;
        drop(why);
        continue;
      }
      if (!chat) {
        chat = await createChat(tx, core, l, handle, {
          jid: m.chat,
          group: m.chat.endsWith("@g.us"),
          name: null,
          lastAt: null,
        });
        chats.set(handle, chat);
      }
      const providerKey = opaque(core, "personal-message", l.id, handle, m.id);
      // One author, one handle: the lid when the worker knows it, else the phone id (or the lid it was mapped to).
      // Tombstones are invisible here (RLS), so `app.personal_sender` (SECURITY DEFINER, owner and link checked) keeps
      // the mapping, moves the author's rows to the lid with tombstones winning, and says whether this message was
      // deleted under any of the author's ids (34-01 security follow-up).
      const { senderHandle, revoked } = await resolveSender(tx, core, l, chat.id, providerKey, m);
      const where = and(
        eq(messagingPersonalMessages.chatId, chat.id),
        eq(messagingPersonalMessages.providerKey, providerKey),
        eq(messagingPersonalMessages.fromMe, m.fromMe),
        senderHandle
          ? eq(messagingPersonalMessages.senderHandle, senderHandle)
          : isNull(messagingPersonalMessages.senderHandle),
      );
      // Already deleted for everyone by this author: no copy, edit or second delete changes anything.
      if (revoked) {
        drop("revoked");
        continue;
      }
      const at = Math.min(now, m.at);
      const expiresAt = at + p.retentionDays * DAY;
      const row = {
        organizationId: l.organizationId,
        linkId: l.id,
        chatId: chat.id,
        ownerUserId: l.ownerUserId,
        providerKey,
        fromMe: m.fromMe,
        senderHandle,
        kind: m.kind,
        sentAt: new Date(at).toISOString(),
        source: m.source,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      if (m.op === "revoke") {
        // Tombstones are invisible (RLS), so these statements never need RETURNING.
        const gone = await tx.delete(messagingPersonalMessages).where(where);
        changed += gone.rowCount ?? 0;
        // Someone else's delete leaves the original row in place, and this insert then conflicts with it.
        if (expiresAt > now)
          await tx
            .insert(messagingPersonalMessages)
            .values({ ...row, body: null, senderName: null, revokedAt: new Date(now).toISOString() })
            .onConflictDoNothing();
        continue;
      }
      if (expiresAt <= now) {
        dropped++;
        drop("expired");
        continue;
      }
      const body = m.text.length ? m.text : null;
      if (m.op === "edit") {
        const edited = await tx
          .update(messagingPersonalMessages)
          .set({ body, editedAt: sql`now()` })
          .where(where)
          .returning({ id: messagingPersonalMessages.id });
        changed += edited.length;
        continue;
      }
      // No RETURNING: an insert must not need the SELECT policy (which also hides expired text).
      const inserted = await tx
        .insert(messagingPersonalMessages)
        .values({ ...row, senderName: storedName(m.senderName), body })
        .onConflictDoNothing();
      stored += inserted.rowCount ?? 0;
      const lastAt = later(chat.lastAt, at);
      if (lastAt !== chat.lastAt) {
        await tx.update(messagingPersonalChats).set({ lastAt }).where(eq(messagingPersonalChats.id, chat.id));
        chat = { ...chat, lastAt };
        chats.set(handle, chat);
      }
    }
    return { stored, changed, dropped, drops };
  });
  core.log.debug({ ...counts }, "messaging.personal_messages");
  return counts;
}

/**
 * ADR-0190: each chat's newest message key, without any text, sealed per chat. A key older than the stored one never
 * replaces it (a page of older history comes with older keys). The chat's last activity follows it; a chat first seen
 * here is created nameless, like one first seen in live traffic.
 */
export async function ingestAnchors(core: Core, lease: Lease, items: PersonalAnchor[]) {
  const counts = await ownerTx(core, lease, async (tx, l) => {
    const handles = items.map((a) => personalChatHandle(core, l.id, a.chat));
    const chats = await chatsByHandle(tx, l, handles);
    const now = Date.now();
    let moved = 0;
    for (const [i, a] of items.entries()) {
      const handle = handles[i] as string;
      const at = Math.min(now, a.at);
      let chat = chats.get(handle);
      if (!chat) {
        chat = await createChat(tx, core, l, handle, {
          jid: a.chat,
          group: a.chat.endsWith("@g.us"),
          name: null,
          lastAt: at,
        });
        chats.set(handle, chat);
      }
      const known = await openAnchor(tx, core, l, chat);
      if (known && known.at > at) continue;
      const value = JSON.stringify({ id: a.id, fromMe: a.fromMe, at });
      const anchorId = await putRecord(tx, core, anchorBinding(l, handle), value, chat.anchorId ?? undefined);
      const lastAt = later(chat.lastAt, at);
      if (anchorId !== chat.anchorId || lastAt !== chat.lastAt)
        await tx
          .update(messagingPersonalChats)
          .set({ anchorId, lastAt })
          .where(eq(messagingPersonalChats.id, chat.id));
      chats.set(handle, { ...chat, anchorId, lastAt });
      moved++;
    }
    return { moved };
  });
  core.log.debug({ ...counts }, "messaging.personal_anchors");
  return counts;
}

/** The worker finished the history it was asked for (or could not fetch it). */
export async function historyDone(
  core: Core,
  lease: Lease,
  f: Extract<MessagingFrame, { kind: "history_done" }>,
) {
  await ownerTx(core, lease, async (tx, l) => {
    await tx
      .update(messagingPersonal)
      .set({
        historyState: f.unavailable ? "unavailable" : "done",
        lastSyncAt: sql`now()`,
        syncFailures: 0,
        updatedAt: sql`now()`,
      })
      .where(eq(messagingPersonal.linkId, l.id));
  });
  core.log.debug({ chats: f.chats, messages: f.messages }, "messaging.personal_history");
}
