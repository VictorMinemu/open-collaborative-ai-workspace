import { randomUUID } from "node:crypto";
import {
  connectLanguage,
  hasHiddenCharacters,
  Id,
  nameSkeleton,
  PersonalDraftEdit,
  type PersonalPermit,
  type PersonalRecipientWarning,
  PersonalSendDetail,
  type PersonalSendView,
  WHATSAPP_LIMITS,
  WhatsAppChatName,
} from "@ocw/contracts";
import {
  agentOnboarding,
  agents,
  agentTurns,
  approvalRequests,
  messages,
  messagingPersonal,
  messagingPersonalChats,
  messagingPersonalDrafts,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, not, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import { actionHash } from "../approval";
import { type Deps, userRoute } from "./access";
import { opaque, openRecord } from "./credentials";
import type { Lease } from "./leases";
import { type Connections, trustedOrigin } from "./link-lifecycle";
import { PERSONAL_CHAT_LABELS, showableName } from "./personal-read";
import { loadPersonalLink, personalAccess } from "./personal-state";
import type { PersonalRef } from "./personal-window";

/**
 * Phase 34 (D-03, PWA-07): the only way a message leaves a member's own WhatsApp. A reply the personal agent drafts
 * becomes ONE private `whatsapp.send` approval (only when the member turned on "send after my approval"; off by
 * default), bound to the hash of the draft id, the owner, the chat, the taint flag and the sha256 of the exact text.
 * Only the owner decides it, and only while the organization switch, the `messaging.personal` grain, a working link,
 * the chat's place in the scope and the setting all still hold. Approving queues exactly one `messaging.personal.send`
 * job (ids only), which sends at most once and never again after an unknown outcome (ADR-0070). The text is erased on
 * every final state; nothing here puts a chat name, a JID, a number or the text in an audit row or a job payload.
 */

export const WHATSAPP_SEND_KIND = "whatsapp.send";
const RESOURCE = "messaging_personal_draft";
/** A draft waits at most 60 minutes from when it was drafted (the plan-11 purge erases it after that). */
const TTL_MS = 60 * 60_000;
export const PERSONAL_SEND_JOB = "messaging.personal.send" as const;
/** How long the send job waits for a drained worker. */
const READY_MS = 60_000;
/** An attempt with no recorded outcome after this long reads as unconfirmed (it is never retried). */
const STALE_ATTEMPT_MS = 5 * 60_000;
/**
 * WR-01: an approved draft its one job never moved (the job is not retried) was never sent. After this long the view
 * reads it as refused, the job refuses it instead of sending, and the tick settles it (`app.settle_stale_personal_drafts`
 * uses the same 10 minutes). All three compare on the database clock.
 */
const STALE_QUEUED_MS = 10 * 60_000;
const queuedTooLong = sql`${messagingPersonalDrafts.updatedAt} < now() - ${sql.raw(`interval '${STALE_QUEUED_MS / 1000} seconds'`)}`;
/** Link states a send may go out on. */
const SENDABLE = new Set<string>(["connected", "syncing"]);

type Lang = "en" | "es";
const COPY = {
  en: {
    summary: "WhatsApp draft to review",
    tainted: "Drafted after reading WhatsApp messages",
    review: "Review",
    to: "To",
    note: "Check",
    self_named:
      "This name may be the one the person chose for themselves, not one from your contacts. Check who this is before you send.",
    group_named: "A group's name is set by its members. Check who is in this group before you send.",
    name_changed: "This group's name changed since you last sent to it. Check it's still the group you mean.",
    same_name:
      "Another of your WhatsApp chats has the same name. Check this is the right one before you send.",
  },
  es: {
    summary: "Borrador de WhatsApp para revisar",
    tainted: "Redactado después de leer mensajes de WhatsApp",
    review: "Revisar",
    to: "Para",
    note: "Comprueba",
    self_named:
      "Este nombre puede ser el que la persona eligió para sí misma, no uno de tus contactos. Comprueba quién es antes de enviar.",
    group_named:
      "El nombre de un grupo lo ponen sus miembros. Comprueba quién está en este grupo antes de enviar.",
    name_changed:
      "El nombre de este grupo ha cambiado desde la última vez que le enviaste. Comprueba que sigue siendo el grupo que quieres.",
    same_name:
      "Otro de tus chats de WhatsApp tiene el mismo nombre. Comprueba que es el correcto antes de enviar.",
  },
} as const satisfies Record<Lang, Record<string, string>>;

/** Why a pending draft can no longer be sent (the web words each one; UI-SPEC §6 blocked reasons). */
export type SendBlock =
  | "org_off"
  | "disconnected"
  | "sending_off"
  | "chat"
  | "recipient_unknown"
  | "hidden_characters";
type DraftRow = typeof messagingPersonalDrafts.$inferSelect;
type SendState = PersonalSendView["state"];

/** One prepared, one-use worker slot for one approved message (whatsapp.ts `personalTransport`). */
export type PersonalTransport = {
  prepare(
    lease: Lease,
    draftId: string,
  ): Promise<{ submit(permit: PersonalPermit): Promise<"submitted" | "unknown" | "refused"> } | null>;
};
export type SendPorts = {
  ready: ((link: PersonalRef, timeoutMs: number) => Promise<void>) | undefined;
  transport: PersonalTransport | null;
};

/** The approval service each core's messaging module registered the kind on (unset = sending is not wired). */
const services = new WeakMap<object, ApprovalService>();

const NEUTRAL = new Set(Object.values(PERSONAL_CHAT_LABELS).map((l) => l.toLowerCase()));
/**
 * The recipient as the owner sees it: a chat name the read model would show (34-09: no address, no run of digits, no
 * invisible character) that is not just a neutral label ("Chat", "Grupo"). Null = the owner cannot tell who receives
 * the message, and a send is refused (`recipient_unknown`). Never a number or masked digits.
 */
function recipientLabel(name: string | null) {
  if (!showableName(name)) return null;
  const parsed = WhatsAppChatName.safeParse(name);
  if (!parsed.success || NEUTRAL.has(parsed.data.trim().toLowerCase())) return null;
  return parsed.data;
}

/** The draft chat's recipient label (owner's transaction), or null. */
async function recipientOf(tx: Tx, chatId: string) {
  return (await recipient(tx, chatId)).label;
}

/** At most this many other chats of the link are compared for `same_name` (a miss only loses a warning). */
const SAME_NAME_SCAN = 20_000;

/**
 * The recipient as the owner sees it and what they must know about it (34 security review, finding 1 and its
 * follow-up), decided live in the owner's transaction. Only the member's own contact name needs no warning:
 * - `self_named`: a one-to-one chat named by a push name the other person chose, or by a name stored before its source
 *   was kept;
 * - `group_named`: a group, whose subject any of its members can set;
 * - `name_changed`: a group's subject changed since the owner last sent to it (`previous_name`);
 * - `same_name`: another chat of the same link has the same name once folded by `nameSkeleton` (NFKC, case, marks,
 *   spaces and a small reviewed table of Latin look-alikes; not full UTS #39). Compared here, in the API, over the
 *   owner's own chat names, never in SQL.
 * All of them are bound into the approval hash with the label, so a card can never be decided on a view without them.
 */
async function recipient(tx: Tx, chatId: string) {
  const c = messagingPersonalChats;
  const [chat] = await tx
    .select({
      name: c.name,
      nameSource: c.nameSource,
      previousName: c.previousName,
      isGroup: c.isGroup,
      linkId: c.linkId,
    })
    .from(c)
    .where(eq(c.id, chatId));
  const label = recipientLabel(chat?.name ?? null);
  const warnings: PersonalRecipientWarning[] = [];
  if (!chat || !label) return { label: null, warnings };
  if (chat.isGroup) warnings.push("group_named");
  else if (chat.nameSource !== "contact") warnings.push("self_named");
  if (chat.isGroup && chat.previousName && chat.previousName !== chat.name) warnings.push("name_changed");
  const key = nameSkeleton(label);
  const others = await tx
    .select({ name: c.name })
    .from(c)
    .where(and(eq(c.linkId, chat.linkId), not(eq(c.id, chatId)), isNotNull(c.name)))
    .limit(SAME_NAME_SCAN);
  if (key && others.some((o) => o.name && nameSkeleton(o.name) === key)) warnings.push("same_name");
  return { label, warnings };
}

/** The draft an approval names, as the owner reads it (in anyone else's transaction RLS returns nothing). */
async function draftOf(tx: Tx, id: string, lock = false) {
  const query = tx.select().from(messagingPersonalDrafts).where(eq(messagingPersonalDrafts.id, id));
  const [row] = lock ? await query.for("update") : await query;
  return row ?? null;
}

async function languageOf(tx: Tx, agentId: string, ownerId: string): Promise<Lang> {
  const [row] = await tx
    .select({ locale: agentOnboarding.locale })
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, agentId), eq(agentOnboarding.ownerUserId, ownerId)))
    .limit(1);
  return connectLanguage(row?.locale ?? null);
}

/**
 * The hash tuple of a stored draft: a changed text (or an erased one) never hashes like the approved one, and neither
 * does a chat renamed after the owner reviewed it (the recipient label shown is part of the action).
 */
async function hashTuple(tx: Tx, d: DraftRow) {
  const { label, warnings } = await recipient(tx, d.chatId);
  // The warnings shown with the recipient are part of the action (only when there are any: older hashes still hold).
  return [
    d.id,
    d.ownerUserId,
    d.chatId,
    d.tainted,
    sha256Hex(d.body ?? ""),
    label,
    ...(warnings.length ? [warnings.join(",")] : []),
  ];
}

/**
 * Why a draft can no longer be sent, decided live in the owner's transaction: the organization switch or the grain
 * (`org_off`), a link that is not working (`disconnected`), the setting (`sending_off`), the chat's place in the scope
 * (`chat`), a recipient the owner cannot identify (`recipient_unknown`), a stored text with hidden characters
 * (`hidden_characters`). Null = it can be sent.
 */
export async function sendBlock(d: Deps, tx: Tx, draft: DraftRow): Promise<SendBlock | null> {
  // Defence in depth: a stored text the owner could not fully read on the card (rows from before the check too).
  if (draft.body && hasHiddenCharacters(draft.body)) return "hidden_characters";
  if (!(await personalAccess(d, tx, draft.ownerUserId)).ok) return "org_off";
  const l = await loadPersonalLink(tx, draft.ownerUserId);
  if (!l || l.id !== draft.linkId || !SENDABLE.has(l.status)) return "disconnected";
  const [p] = await tx
    .select({ allowSend: messagingPersonal.allowSend, scope: messagingPersonal.scope })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, l.id));
  if (!p?.allowSend) return "sending_off";
  const [chat] = await tx
    .select({ allowed: messagingPersonalChats.allowed })
    .from(messagingPersonalChats)
    .where(and(eq(messagingPersonalChats.id, draft.chatId), eq(messagingPersonalChats.linkId, l.id)));
  if (!chat || p.scope === "none" || (p.scope === "chosen" && !chat.allowed)) return "chat";
  if (!(await recipientOf(tx, draft.chatId))) return "recipient_unknown";
  return null;
}

/** The agent is still the owner's own personal agent. */
async function ownersAgent(tx: Tx, agentId: string, ownerId: string) {
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, ownerId),
        isNull(agents.deletedAt),
      ),
    )
    .limit(1);
  return !!agent;
}

/** The newest request of a draft (an edit re-issues it), or null. */
async function latestRequest(tx: Tx, draftId: string) {
  const [row] = await tx
    .select()
    .from(approvalRequests)
    .where(and(eq(approvalRequests.kind, WHATSAPP_SEND_KIND), eq(approvalRequests.resourceId, draftId)))
    .orderBy(desc(approvalRequests.createdAt), desc(approvalRequests.id))
    .limit(1);
  return row ?? null;
}

/** The owner's view of one request (UI-SPEC §6): its state derived from the draft, the request and the live checks. */
async function viewOf(d: Deps, tx: Tx, approval: ApprovalRow, draft: DraftRow) {
  const latest = await latestRequest(tx, draft.id);
  const replacedBy = latest && latest.id !== approval.id ? latest.id : null;
  const expired = Date.parse(approval.expiresAt) <= Date.now();
  let state: SendState;
  let reason: SendBlock | null = null;
  switch (draft.state) {
    case "submitted":
      state = "sent";
      break;
    case "unknown":
      state = "unconfirmed";
      break;
    case "refused":
      state = "refused";
      break;
    case "cancelled":
      state = "discarded";
      break;
    case "queued": {
      const [age] = await tx
        .select({ stale: sql<boolean>`${queuedTooLong}` })
        .from(messagingPersonalDrafts)
        .where(eq(messagingPersonalDrafts.id, draft.id));
      state = age?.stale ? "refused" : "sending";
      break;
    }
    case "attempting":
      state =
        draft.attemptedAt && Date.now() - Date.parse(draft.attemptedAt) > STALE_ATTEMPT_MS
          ? "unconfirmed"
          : "sending";
      break;
    default:
      if (replacedBy || approval.status === "denied") state = "discarded";
      else if (approval.status === "failed") state = "refused";
      else if (approval.status !== "pending") state = "sending";
      else if (expired || !draft.body) state = "expired";
      else {
        reason = await sendBlock(d, tx, draft);
        state = reason ? "blocked" : "pending";
      }
  }
  const [chat] = await tx
    .select({ group: messagingPersonalChats.isGroup })
    .from(messagingPersonalChats)
    .where(eq(messagingPersonalChats.id, draft.chatId));
  const { label, warnings } = await recipient(tx, draft.chatId);
  const shown = state === "pending" || state === "blocked" || state === "sending";
  return PersonalSendDetail.parse({
    approvalId: approval.id,
    draftId: draft.id,
    actionHash: approval.actionHash,
    replacedBy,
    view: {
      chatName: label,
      group: !!chat?.group,
      body: shown ? draft.body : null,
      digest: draft.digest,
      // Every draft answers a WhatsApp chat (rows stored untainted before that rule included).
      tainted: true,
      edited: draft.edited,
      state,
      reason,
      recipientWarnings: warnings,
    },
  });
}

/** The `whatsapp.send` kind (copied from `work_zone.change`'s server-apply shape). */
function sendKind(d: Deps): ApprovalKind {
  const { core } = d;
  const load = (tx: Tx, row: ApprovalRow) => draftOf(tx, row.resourceId);
  return {
    kind: WHATSAPP_SEND_KIND,
    mode: "server_apply",
    resourceType: RESOURCE,
    ttlMs: TTL_MS,
    // Draft first, then the request: the same order as the edit route (no deadlock between an edit and a decision).
    async lockSources(tx, row) {
      await draftOf(tx, row.resourceId, true);
    },
    async hashInput(tx, row) {
      const draft = await load(tx, row);
      if (!draft) throw conflict("This draft is gone", "draft_gone");
      return hashTuple(tx, draft);
    },
    async canDecide(tx, userId, row) {
      if (row.requestedForUserId !== userId) return false;
      const draft = await load(tx, row);
      return !!draft && draft.ownerUserId === userId && (await ownersAgent(tx, draft.agentId, userId));
    },
    // Denial stays available (the owner can always discard, which erases the text); approval needs every live check.
    async readyToApprove(tx, row) {
      const draft = await load(tx, row);
      return !!draft?.body && draft.state === "pending" && (await sendBlock(d, tx, draft)) === null;
    },
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async isPrivate() {
      return true;
    },
    async gone(tx, row) {
      const draft = await load(tx, row);
      if (!draft) return "draft_gone";
      return actionHash(row.kind, await hashTuple(tx, draft)) === row.actionHash ? null : "draft_changed";
    },
    async view(tx, row) {
      const draft = await load(tx, row);
      const lang = draft ? await languageOf(tx, draft.agentId, draft.ownerUserId) : "en";
      const { label, warnings } = draft ? await recipient(tx, draft.chatId) : { label: null, warnings: [] };
      return {
        type: "fields",
        title: COPY[lang].summary,
        fields: label
          ? [
              { label: COPY[lang].to, value: label },
              ...warnings.map((w) => ({ label: COPY[lang].note, value: COPY[lang][w] })),
            ]
          : [],
      };
    },
    async headline(tx, row) {
      const draft = await load(tx, row);
      const lang = draft ? await languageOf(tx, draft.agentId, draft.ownerUserId) : "en";
      return { title: COPY[lang].summary, context: null, requester: "Personal agent", tags: [] };
    },
    async link(tx, row) {
      const draft = await load(tx, row);
      return { display: "summary", edited: !!draft?.edited };
    },
    // The stored card says only that a draft waits: the chat and the text reach the owner through the live view.
    async card(tx, row) {
      const draft = await load(tx, row);
      if (!draft) throw conflict("This draft is gone", "draft_gone");
      const lang = await languageOf(tx, draft.agentId, draft.ownerUserId);
      const { warnings } = await recipient(tx, draft.chatId);
      return {
        inlineDecision: false,
        warnings: [COPY[lang].tainted, ...warnings.map((w) => COPY[lang][w])],
        card: {
          kind: "approval",
          title: "WhatsApp",
          status: "pending",
          summary: COPY[lang].summary,
          fields: [],
          actions: [{ kind: "open", label: COPY[lang].review, target: `/approvals/${row.id}` }],
        },
      };
    },
    async apply(tx, row, { deciderUserId }) {
      const draft = await draftOf(tx, row.resourceId, true);
      if (!draft || draft.ownerUserId !== deciderUserId || draft.state !== "pending" || !draft.body)
        return { ok: false, code: "draft_changed" };
      const block = await sendBlock(d, tx, draft);
      if (block) return { ok: false, code: block };
      await tx
        .update(messagingPersonalDrafts)
        .set({ state: "queued", updatedAt: sql`now()` })
        .where(and(eq(messagingPersonalDrafts.id, draft.id), eq(messagingPersonalDrafts.state, "pending")));
      // The owner approved with the group's rename shown (bound into the hash): from now on it is the name they know.
      await tx
        .update(messagingPersonalChats)
        .set({ previousName: null })
        .where(
          and(eq(messagingPersonalChats.id, draft.chatId), isNotNull(messagingPersonalChats.previousName)),
        );
      await core.jobs.sendInTx(tx, PERSONAL_SEND_JOB, {
        organizationId: draft.organizationId,
        userId: draft.ownerUserId,
        draftId: draft.id,
      });
      return { ok: true };
    },
    // A denied (Descartar) or failed request leaves nothing to send: the draft is cancelled and its text erased.
    async settled(tx, row) {
      await tx
        .update(messagingPersonalDrafts)
        .set({ state: "cancelled", updatedAt: sql`now()` })
        .where(
          and(eq(messagingPersonalDrafts.id, row.resourceId), eq(messagingPersonalDrafts.state, "pending")),
        );
    },
  };
}

/** Registers the kind once per approval service and binds it to this core (for the agent-channel draft route). */
export function createPersonalSend(d: Deps, approvals: ApprovalService) {
  approvals.register(sendKind(d));
  services.set(d.core, approvals);
}

/**
 * The drafts a purge is about to delete (a chat leaving the scope, a disconnect), read in the owner's transaction:
 * the link's drafts, narrowed by `also`. Pass them to `closePurgedSends` once they are deleted.
 */
export async function draftsToPurge(tx: Tx, linkId: string, also?: SQL) {
  const rows = await tx
    .select({ id: messagingPersonalDrafts.id })
    .from(messagingPersonalDrafts)
    .where(and(eq(messagingPersonalDrafts.linkId, linkId), also));
  return rows.map((r) => r.id);
}

/**
 * Closes the pending `whatsapp.send` requests of drafts a purge just deleted, in the same transaction, through the
 * approval service's `closeGone` (`draft_gone`, audited `approval.closed` with ids only, the card mirrored as failed):
 * a gone draft no longer waits on the owner's chat for its 60 minutes nor counts toward the pending cap.
 */
export async function closePurgedSends(tx: Tx, core: Core, draftIds: readonly string[]) {
  const approvals = services.get(core);
  if (!approvals || !draftIds.length) return [];
  const rows = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, WHATSAPP_SEND_KIND),
        inArray(approvalRequests.resourceId, [...draftIds]),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (!rows.length) return [];
  return approvals.closeGone(tx, { ids: rows.map((r) => r.id) });
}

/** Where a request's card goes: the drafting turn's conversation, in reply to the owner's message. */
async function cardTarget(
  tx: Tx,
  turn: { agentId: string; conversationId: string; messageId: string | null },
) {
  const [asked] = turn.messageId
    ? await tx
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, turn.messageId))
        .limit(1)
    : [];
  return {
    agentId: turn.agentId,
    conversationId: turn.conversationId,
    ...(turn.messageId ? { inReplyToMessageId: turn.messageId } : {}),
    threadRootMessageId: asked?.threadId ?? null,
  };
}

export type ProposeInput = {
  turn: {
    eventId: string;
    agentId: string;
    userId: string;
    conversationId: string;
    messageId: string | null;
    tainted: boolean;
  };
  linkId: string;
  chatId: string;
  text: string;
  /** Claims the tool call: called once the call is admitted, before anything is written. */
  admit: () => Promise<void>;
};
export type ProposeResult =
  | { ok: true; approvalId: string; messageId: string }
  | { ok: false; code: "too_many_pending" | "hidden_characters" };

/**
 * The draft route's send branch (sending after approval on; the caller checked the chat). Under one advisory lock per
 * agent and owner: the same text from the same turn returns its open card (a lost answer), at most 10 requests wait per
 * agent and owner, and otherwise one draft row and one private request are made, mirrored as a card in the turn's
 * conversation. Runs in the owner's transaction. Null when this core has no send kind (nothing is posted).
 */
export async function proposePersonalSend(
  tx: Tx,
  core: Core,
  input: ProposeInput,
): Promise<ProposeResult | null> {
  const approvals = services.get(core);
  if (!approvals) return null;
  // Refused, never stripped: the digest covers exactly the text the owner reads (and nothing is echoed back).
  if (hasHiddenCharacters(input.text)) return { ok: false, code: "hidden_characters" };
  const { turn } = input;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`whatsapp:send:${turn.agentId}:${turn.userId}`}, 0))`,
  );
  const digest = sha256Hex(input.text);
  const [same] = await tx
    .select({ id: approvalRequests.id, messageId: approvalRequests.cardMessageId })
    .from(messagingPersonalDrafts)
    .innerJoin(
      approvalRequests,
      and(
        eq(approvalRequests.resourceId, messagingPersonalDrafts.id),
        eq(approvalRequests.kind, WHATSAPP_SEND_KIND),
      ),
    )
    .where(
      and(
        eq(messagingPersonalDrafts.eventId, turn.eventId),
        eq(messagingPersonalDrafts.chatId, input.chatId),
        eq(messagingPersonalDrafts.digest, digest),
        eq(messagingPersonalDrafts.state, "pending"),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt} > now()`,
      ),
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  if (same?.messageId) {
    await input.admit();
    return { ok: true, approvalId: same.id, messageId: same.messageId };
  }
  const [pending] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, WHATSAPP_SEND_KIND),
        eq(approvalRequests.requestedByAgentId, turn.agentId),
        eq(approvalRequests.requestedForUserId, turn.userId),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt} > now()`,
      ),
    );
  if ((pending?.n ?? 0) >= WHATSAPP_LIMITS.pendingSends) return { ok: false, code: "too_many_pending" };
  await input.admit();
  const [draft] = await tx
    .insert(messagingPersonalDrafts)
    .values({
      organizationId: tenantOf(tx).organizationId,
      linkId: input.linkId,
      chatId: input.chatId,
      ownerUserId: turn.userId,
      agentId: turn.agentId,
      eventId: turn.eventId,
      body: input.text,
      digest,
      // A reply to a WhatsApp chat answers outside content whatever this one turn read (an earlier turn, a follow-up
      // run): every send draft is tainted, so its card always carries the "drafted after reading WhatsApp" notice.
      tainted: true,
    })
    .returning({ id: messagingPersonalDrafts.id });
  if (!draft) throw new Error("personal draft insert returned no row");
  const made = await approvals.request(tx, {
    kind: WHATSAPP_SEND_KIND,
    resourceId: draft.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: turn.userId,
    eventId: turn.eventId,
    card: await cardTarget(tx, turn),
  });
  if (!made.cardMessageId) throw new Error("whatsapp.send card was not posted");
  return { ok: true, approvalId: made.id, messageId: made.cardMessageId };
}

const SendParams = z.object({ approvalId: Id });

/**
 * The owner's routes: `GET /me/whatsapp/sends/:approvalId` (the live view of one request) and
 * `PATCH /me/whatsapp/drafts/:id` (Editar: re-issues the draft for the new text). Anyone else gets 404.
 */
export function registerPersonalSend(app: App, d: Deps, _c: Connections, approvals: ApprovalService) {
  const { core } = d;
  const auth = userRoute(d);

  app.get(
    "/me/whatsapp/sends/:approvalId",
    { ...auth, schema: { params: SendParams, response: { 200: PersonalSendDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { userId } = authOf(req);
        const [approval] = await tx
          .select()
          .from(approvalRequests)
          .where(
            and(
              eq(approvalRequests.id, req.params.approvalId),
              eq(approvalRequests.kind, WHATSAPP_SEND_KIND),
              eq(approvalRequests.requestedForUserId, userId),
            ),
          );
        const draft = approval ? await draftOf(tx, approval.resourceId) : null;
        if (!approval || !draft || draft.ownerUserId !== userId) throw notFound();
        return viewOf(d, tx, approval, draft);
      }),
  );

  app.patch(
    "/me/whatsapp/drafts/:id",
    {
      ...auth,
      schema: {
        params: z.object({ id: Id }),
        body: PersonalDraftEdit,
        response: { 200: PersonalSendDetail },
      },
    },
    async (req) => {
      trustedOrigin(d, req);
      return core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { userId } = authOf(req);
        const draft = await draftOf(tx, req.params.id, true);
        if (!draft || draft.ownerUserId !== userId) throw notFound();
        if (hasHiddenCharacters(req.body.body))
          throw badRequest(
            "The text contains invisible or direction-changing characters.",
            "hidden_characters",
          );
        const current = await latestRequest(tx, draft.id);
        if (!current || current.status !== "pending" || Date.parse(current.expiresAt) <= Date.now())
          throw conflict("This draft can no longer be changed.", "approval_expired");
        if (draft.state !== "pending" || !draft.body)
          throw conflict("This draft can no longer be changed.", "draft_closed");
        if (draft.digest !== req.body.expectedDigest || sha256Hex(draft.body) !== draft.digest)
          throw conflict("This draft changed. Review it again.", "draft_changed");
        const block = await sendBlock(d, tx, draft);
        if (block) throw conflict("This draft can no longer be sent.", block);
        const digest = sha256Hex(req.body.body);
        if (digest === draft.digest) return viewOf(d, tx, current, draft);
        // An edit never extends the draft's 60 minutes (the purge erases it then).
        const left = Date.parse(draft.createdAt) + TTL_MS - Date.now();
        if (left < 1_000) throw conflict("This draft can no longer be changed.", "approval_expired");
        await tx
          .update(messagingPersonalDrafts)
          .set({ body: req.body.body, digest, edited: true, updatedAt: sql`now()` })
          .where(eq(messagingPersonalDrafts.id, draft.id));
        // The old request no longer hashes like the stored draft: closed as changed, its card with it.
        await approvals.closeGone(tx, { ids: [current.id] });
        const [turn] = await tx
          .select({ conversationId: agentTurns.conversationId, messageId: agentTurns.messageId })
          .from(agentTurns)
          .where(eq(agentTurns.eventId, draft.eventId))
          .limit(1);
        const made = await approvals.request(tx, {
          kind: WHATSAPP_SEND_KIND,
          resourceId: draft.id,
          requestedByAgentId: draft.agentId,
          requestedForUserId: userId,
          eventId: draft.eventId,
          ttlMs: Math.floor(left),
          ...(turn
            ? {
                card: await cardTarget(tx, {
                  agentId: draft.agentId,
                  conversationId: turn.conversationId,
                  messageId: turn.messageId,
                }),
              }
            : {}),
        });
        await core.audit.record(tx, {
          action: "messaging.personal_draft_edited",
          resourceType: RESOURCE,
          resourceId: draft.id,
          metadata: { draftId: draft.id, approvalId: made.id, replaced: current.id },
        });
        const [next] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, made.id));
        const edited = await draftOf(tx, draft.id);
        if (!next || !edited) throw new Error("whatsapp.send re-issue returned no row");
        return viewOf(d, tx, next, edited);
      });
    },
  );
}

// ------------------------------------------------------------------------------------------------- the send job

type SendJob = { organizationId: string; userId: string; draftId: string };
export type Outcome = "submitted" | "unknown" | "refused";

/**
 * `messaging.personal.send`: one attempt for one approved draft, never resent. In the owner's transaction the draft
 * moves from queued to attempting with a fresh attempt id (any other state: nothing to do, so a retried or duplicated
 * job sends nothing). Then a drained worker (`ready`, up to 60 s), a one-use worker slot (`prepare`), a personal permit
 * issued after re-checking every live condition (3 s expiry, opaque provider id), one `personal_send`, and the outcome
 * recorded once: submitted, unknown or refused, each final, each erasing the text.
 */
export async function runPersonalSend(d: Deps, ports: SendPorts, job: SendJob) {
  const { core } = d;
  const owner = { organizationId: job.organizationId, userId: job.userId };
  const attemptId = randomUUID();
  const started = await core.db.withTenant(owner, async (tx) => {
    const draft = await draftOf(tx, job.draftId, true);
    if (!draft || draft.ownerUserId !== job.userId || draft.state !== "queued") return null;
    // WR-01: a job that starts after the cutoff (the view already reads the draft as refused) never sends it.
    const [late] = await tx
      .update(messagingPersonalDrafts)
      .set({ state: "refused", body: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(messagingPersonalDrafts.id, draft.id),
          eq(messagingPersonalDrafts.state, "queued"),
          queuedTooLong,
        ),
      )
      .returning({ id: messagingPersonalDrafts.id });
    if (late) {
      await auditPersonalSent(core, tx, draft, null, "refused", "stale");
      return null;
    }
    const [moved] = await tx
      .update(messagingPersonalDrafts)
      .set({ state: "attempting", attemptId, attemptedAt: sql`clock_timestamp()`, updatedAt: sql`now()` })
      .where(
        and(
          eq(messagingPersonalDrafts.id, draft.id),
          eq(messagingPersonalDrafts.state, "queued"),
          not(queuedTooLong),
        ),
      )
      .returning();
    return moved ?? null;
  });
  if (!started) return;
  const finish = (outcome: Outcome, reason?: "unavailable" | "blocked" | "expired") =>
    recordOutcome(d, owner, started, attemptId, outcome, reason);
  if (!started.body) return finish("refused", "expired");
  const ref = { organizationId: job.organizationId, linkId: started.linkId };
  try {
    if (!ports.ready || !ports.transport) throw new Error("WhatsApp is unavailable");
    await ports.ready(ref, READY_MS);
  } catch {
    return finish("refused", "unavailable");
  }
  const lease = await core.db.withTenant(owner, async (tx) => {
    const l = await loadPersonalLink(tx, job.userId);
    return l?.id === started.linkId && l.writer
      ? { organizationId: l.organizationId, linkId: l.id, writer: l.writer, epoch: l.epoch }
      : null;
  });
  const slot = lease ? await ports.transport.prepare(lease, started.id).catch(() => null) : null;
  if (!lease || !slot) return finish("refused", "unavailable");
  // No network I/O inside the permit transaction.
  const permit = await core.db.withTenant(owner, (tx) => issuePermit(d, tx, started.id, attemptId, lease));
  if (!permit) return finish("refused", "blocked");
  let outcome: Outcome;
  try {
    outcome = Date.now() < permit.expiresAt ? await slot.submit(permit) : "refused";
  } catch {
    outcome = "unknown";
  }
  return finish(outcome);
}

/** Re-checks the attempt and every live condition, opens the sealed chat address and builds the one-use permit. */
async function issuePermit(
  d: Deps,
  tx: Tx,
  draftId: string,
  attemptId: string,
  lease: Lease,
): Promise<PersonalPermit | null> {
  const { core } = d;
  const draft = await draftOf(tx, draftId, true);
  if (!draft?.body || draft.state !== "attempting" || draft.attemptId !== attemptId) return null;
  if (await sendBlock(d, tx, draft)) return null;
  const l = await loadPersonalLink(tx, draft.ownerUserId, true);
  if (!l || l.id !== lease.linkId || l.writer !== lease.writer || l.epoch !== lease.epoch) return null;
  const [chat] = await tx
    .select({ handle: messagingPersonalChats.handle, addressId: messagingPersonalChats.addressId })
    .from(messagingPersonalChats)
    .where(eq(messagingPersonalChats.id, draft.chatId));
  if (!chat?.addressId) return null;
  // The same binding as the ingest's seal (personal-ingest.ts addressBinding).
  const peer = await openRecord(
    tx,
    core,
    {
      organizationId: l.organizationId,
      linkId: l.id,
      provider: l.provider,
      generation: 0,
      kind: "address",
      handle: chat.handle,
    },
    chat.addressId,
  ).catch(() => null);
  if (!peer) return null;
  const expiresAt = Math.min(Date.now() + 3000, Date.parse(l.leaseUntil ?? ""));
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  const providerId = opaque(core, "outbound-id", l.id, draft.chatId, draft.id).slice(0, 32).toUpperCase();
  await tx
    .update(messagingPersonalDrafts)
    .set({ providerId, updatedAt: sql`now()` })
    .where(eq(messagingPersonalDrafts.id, draft.id));
  return {
    outboxId: draft.id,
    attemptId,
    linkId: l.id,
    epoch: l.epoch,
    expiresAt,
    digest: draft.digest,
    peer,
    providerId,
    text: draft.body,
  } as PersonalPermit;
}

/** Records the one outcome of an attempt (only the attempt that moved the draft), erasing the text, audited by id. */
async function recordOutcome(
  d: Deps,
  owner: { organizationId: string; userId: string },
  draft: DraftRow,
  attemptId: string,
  outcome: Outcome,
  reason?: string,
) {
  const { core } = d;
  await core.db.withTenant(owner, async (tx) => {
    const [done] = await tx
      .update(messagingPersonalDrafts)
      .set({ state: outcome, body: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(messagingPersonalDrafts.id, draft.id),
          eq(messagingPersonalDrafts.state, "attempting"),
          eq(messagingPersonalDrafts.attemptId, attemptId),
        ),
      )
      .returning({ id: messagingPersonalDrafts.id });
    if (!done) return;
    await auditPersonalSent(core, tx, draft, attemptId, outcome, reason);
  });
}

/**
 * The one `messaging.personal_sent` audit of a draft's final outcome: ids, the outcome and a closed reason, never the
 * text, the chat or a number. `system` = settled by the tick (WR-01: `stale`), not by the owner's send job.
 */
export async function auditPersonalSent(
  core: Core,
  tx: Tx,
  draft: { id: string; agentId: string; ownerUserId: string },
  attemptId: string | null,
  outcome: Outcome,
  reason?: string,
  system = false,
) {
  const approval = await latestRequest(tx, draft.id);
  await core.audit.record(tx, {
    action: "messaging.personal_sent",
    resourceType: RESOURCE,
    resourceId: draft.id,
    actorKind: system ? "system" : "user",
    actorId: system ? null : draft.ownerUserId,
    agentId: draft.agentId,
    userId: draft.ownerUserId,
    result: outcome === "submitted" ? "success" : outcome === "unknown" ? "error" : "denied",
    metadata: {
      draftId: draft.id,
      approvalId: approval?.id ?? null,
      attemptId,
      outcome,
      ...(reason ? { reason } : {}),
    },
  });
}
