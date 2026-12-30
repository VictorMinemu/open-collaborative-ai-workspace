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
  WHATSAPP_SEND_KIND as SEND_KIND,
  WHATSAPP_LIMITS,
  WHATSAPP_RISK_SENTENCE,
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
import { and, desc, eq, inArray, isNotNull, isNull, not, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { ApprovalKind, ApprovalRow, ApprovalService, JudgedSend, PreparedStartCheck } from "../approval";
import { actionHash, consentScope, wholeOnCard } from "../approval";
import { type Deps, userRoute } from "./access";
import { opaque, openRecord } from "./credentials";
import type { Lease } from "./leases";
import { type Connections, trustedOrigin } from "./link-lifecycle";
import { PERSONAL_CHAT_LABELS, showableName } from "./personal-read";
import { applySettings, settingsRevision } from "./personal-scope";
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

export const WHATSAPP_SEND_KIND = SEND_KIND;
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
    similar_name:
      "Other WhatsApp chats of yours also go by this name. Check this is the one you mean before you send.",
    already_sent:
      "This same text already went to this chat in the last day. Check WhatsApp before you send it again.",
    maybe_sent:
      "A message with this text to this chat may already have arrived. Check WhatsApp before you send it again.",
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
    similar_name:
      "Otros de tus chats de WhatsApp también llevan este nombre. Comprueba que es el que quieres antes de enviar.",
    already_sent:
      "Este mismo texto ya se envió a este chat en el último día. Compruébalo en WhatsApp antes de enviarlo otra vez.",
    maybe_sent:
      "Puede que un mensaje con este texto ya haya llegado a este chat. Compruébalo en WhatsApp antes de enviarlo otra vez.",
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
 * - `similar_name` (ADR-0202): another chat of the same kind (a person, or a group) holds this name as whole words
 *   ("Ana García" beside "Ana"), allowed or not, compared in `nameSkeleton` form: "send it to Ana" may mean either. A
 *   group named after someone is not a person of that name. Only this direction is fixed: "Ana García" beside "Ana" is
 *   the second question's to read (`pickOf`), or every full name would need the card. It leaves the words nothing to settle
 *   (`needsCard`) and is only shown on the card.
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
    .select({ name: c.name, isGroup: c.isGroup })
    .from(c)
    .where(and(eq(c.linkId, chat.linkId), not(eq(c.id, chatId)), isNotNull(c.name)))
    .limit(SAME_NAME_SCAN);
  if (key && others.some((o) => o.name && nameSkeleton(o.name) === key)) warnings.push("same_name");
  if (
    others.some((o) => {
      const other = o.isGroup === chat.isGroup ? recipientLabel(o.name) : null;
      return !!other && nameSkeleton(other) !== key && holds(other, label);
    })
  )
    warnings.push("similar_name");
  return { label, warnings };
}

/** A name as whole words, folded: what `phrase(a).includes(phrase(b))` compares (one word is never part of another). */
const phrase = (name: string) =>
  ` ${name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ")} `;
/** Whether `name` answers to `way`: the whole of it, or whole words of it ("Ana" is also "Ana María"). */
const answersTo = (name: string, way: string) =>
  phrase(way).trim() !== "" && phrase(name).includes(phrase(way));
/** `phrase` over the comparison form (`nameSkeleton`), so that look-alike letters meet. */
const words = (name: string) => phrase(nameSkeleton(name));
/** `answersTo` in that form: whether chat `name` holds the whole of `way` as whole words. */
const holds = (name: string, way: string) => words(way).trim() !== "" && words(name).includes(words(way));

/** Every named chat of the link, with its label (a name the owner can recognise) and whether it is readable now. */
async function namedChats(tx: Tx, linkId: string) {
  const c = messagingPersonalChats;
  const rows = await tx
    .select({ id: c.id, name: c.name, allowed: c.allowed, scope: messagingPersonal.scope })
    .from(c)
    .innerJoin(messagingPersonal, eq(messagingPersonal.linkId, c.linkId))
    .where(and(eq(c.linkId, linkId), isNotNull(c.name)))
    .limit(SAME_NAME_SCAN);
  return rows.flatMap((r) => {
    const label = recipientLabel(r.name);
    if (!label) return [];
    const open = r.scope === "all" || (r.scope === "chosen" && r.allowed);
    return [{ id: r.id, label, open }];
  });
}

export type ChatNamed =
  | { ok: true; chatId: string }
  | { ok: false; code: "no_chat_named" | "several_chats" | "chat_not_allowed" };

/**
 * ADR-0189: the chat the owner named, found by the API so that nothing from WhatsApp reaches the model. The same name
 * (`nameSkeleton`) first, else the one chat whose name holds it as whole words. Several = ask; a match only among chats
 * that are not allowed = not allowed. Owner's transaction.
 */
export async function chatNamed(tx: Tx, linkId: string, to: string): Promise<ChatNamed> {
  const all = await namedChats(tx, linkId);
  const key = nameSkeleton(to);
  const pick = (chats: typeof all) => {
    const same = chats.filter((c) => key !== "" && nameSkeleton(c.label) === key);
    return same.length ? same : chats.filter((c) => answersTo(c.label, to));
  };
  const found = pick(all.filter((c) => c.open));
  const [only] = found;
  if (only && found.length === 1) return { ok: true, chatId: only.id };
  if (found.length > 1) return { ok: false, code: "several_chats" };
  return { ok: false, code: pick(all).length ? "chat_not_allowed" : "no_chat_named" };
}

/** Warnings that leave real doubt about who receives it: the card shows them, a word in the chat cannot settle them. */
const DOUBT: ReadonlySet<PersonalRecipientWarning> = new Set(["self_named", "name_changed", "same_name"]);

/**
 * ADR-0189: a group whose name anyone in it can set (`group_named`, shown on every group's card) leaves no doubt when
 * the owner chose it among their allowed chats (scope `chosen`) or already sent to it once from a card. With scope
 * `all` and no earlier send, a group named like a person could be anyone: only the tap on its card counts.
 */
async function groupInDoubt(tx: Tx, draft: { id: string; chatId: string }) {
  const c = messagingPersonalChats;
  const [chat] = await tx
    .select({ isGroup: c.isGroup, allowed: c.allowed, scope: messagingPersonal.scope })
    .from(c)
    .innerJoin(messagingPersonal, eq(messagingPersonal.linkId, c.linkId))
    .where(eq(c.id, draft.chatId));
  if (!chat?.isGroup) return false;
  if (chat.scope === "chosen" && chat.allowed) return false;
  const d = messagingPersonalDrafts;
  const [sent] = await tx
    .select({ id: d.id })
    .from(d)
    .where(and(eq(d.chatId, draft.chatId), eq(d.state, "submitted"), not(eq(d.id, draft.id))))
    .limit(1);
  return !sent;
}

/**
 * ADR-0202: whether the same text already went to the same chat in the last 24 hours (the `maybeSent` window). On the
 * person's words that is the card's to decide, and the card says so; a retry of the same message is answered before
 * this ("already sent", no card).
 */
async function sentRecently(tx: Tx, d: DraftRow) {
  const [row] = await tx
    .select({ id: messagingPersonalDrafts.id })
    .from(messagingPersonalDrafts)
    .where(
      and(
        eq(messagingPersonalDrafts.chatId, d.chatId),
        eq(messagingPersonalDrafts.digest, d.digest),
        not(eq(messagingPersonalDrafts.id, d.id)),
        eq(messagingPersonalDrafts.state, "submitted"),
        sql`${messagingPersonalDrafts.createdAt} > now() - interval '24 hours'`,
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * ADR-0189: whether the same text to the same chat may already have arrived (in flight, or its outcome unknown, in the
 * last 24 hours). A send whose outcome is unknown is never resent on words alone.
 */
async function maybeSent(tx: Tx, d: DraftRow) {
  const [row] = await tx
    .select({ id: messagingPersonalDrafts.id })
    .from(messagingPersonalDrafts)
    .where(
      and(
        eq(messagingPersonalDrafts.chatId, d.chatId),
        eq(messagingPersonalDrafts.digest, d.digest),
        not(eq(messagingPersonalDrafts.id, d.id)),
        inArray(messagingPersonalDrafts.state, ["queued", "attempting", "unknown"]),
        sql`${messagingPersonalDrafts.createdAt} > now() - interval '24 hours'`,
      ),
    )
    .limit(1);
  return !!row;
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

type SendAction = Pick<DraftRow, "ownerUserId" | "chatId" | "tainted" | "body" | "enableSend" | "linkId">;

/** What a draft does, without its own id (ADR-0202: also before the draft exists, for the judge's answer). */
async function actionAtoms(tx: Tx, d: SendAction) {
  const { label, warnings } = await recipient(tx, d.chatId);
  // The warnings shown with the recipient are part of the action (only when there are any: older hashes still hold).
  return [
    d.ownerUserId,
    d.chatId,
    d.tainted,
    sha256Hex(d.body ?? ""),
    label,
    ...(warnings.length ? [warnings.join(",")] : []),
    // ADR-0189: approving it also turns sending on, as it is now (only when it does: older hashes still hold).
    ...(d.enableSend && !(await sendingOn(tx, d.linkId)) ? ["turns_on_sending"] : []),
  ];
}

/**
 * The hash tuple of a stored draft: a changed text (or an erased one) never hashes like the approved one, and neither
 * does a chat renamed after the owner reviewed it (the recipient label shown is part of the action).
 */
async function hashTuple(tx: Tx, d: DraftRow) {
  return [d.id, ...(await actionAtoms(tx, d))];
}

/**
 * ADR-0202: the WhatsApp as the judge reads it: the chat's name, whether it is a group and the whole text. Beside it,
 * for the second question only, every other named chat of the link (people and groups, allowed or not), from which
 * `pickOf` keeps those the person's words reach. The first question never reads them, and they never reach the agent,
 * an answer or an audit.
 */
async function judgedSend(tx: Tx, d: SendAction): Promise<JudgedSend | null> {
  const c = messagingPersonalChats;
  const label = await recipientOf(tx, d.chatId);
  const [chat] = await tx.select({ group: c.isGroup, linkId: c.linkId }).from(c).where(eq(c.id, d.chatId));
  if (!label || !chat || !d.body) return null;
  // Every other named chat of the link, people and groups, allowed or not: `pickOf` keeps those the words reach.
  const rows = await tx
    .select({ name: c.name, group: c.isGroup })
    .from(c)
    .where(and(eq(c.linkId, chat.linkId), not(eq(c.id, d.chatId)), isNotNull(c.name)))
    .orderBy(c.id)
    .limit(SAME_NAME_SCAN);
  return {
    kind: "whatsapp",
    chat: label,
    group: chat.group,
    text: d.body,
    shownWhole: wholeOnCard(d.body),
    chats: rows.flatMap((r) => {
      const name = recipientLabel(r.name);
      return name ? [{ name, group: r.group }] : [];
    }),
  };
}

/**
 * ADR-0202 (option 3): a group is never sent on words, whatever either question says: it waits on its card. A run of
 * the first question sent to a group named like a person on words that asked for that person. People keep sending on
 * words. A yes under a group's card is ADR-0189's, unchanged.
 */
async function onlyByCard(tx: Tx, chatId: string) {
  const [chat] = await tx
    .select({ group: messagingPersonalChats.isGroup })
    .from(messagingPersonalChats)
    .where(eq(messagingPersonalChats.id, chatId));
  return chat?.group !== false;
}

/** ADR-0202: at most this many WhatsApps go out on one message's words; the next ones wait on their cards. */
const WORDS_PER_MESSAGE = 3;

/** Whether "Send when I ask in my chat" is on (it lives only with sending). */
async function byWordsOn(tx: Tx, linkId: string) {
  const [p] = await tx
    .select({ allowSend: messagingPersonal.allowSend, sendByWords: messagingPersonal.sendByWords })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, linkId));
  return !!p?.allowSend && p.sendByWords;
}

/** How many WhatsApps this message already sent on its words (ADR-0202). */
async function sentOnWords(tx: Tx, messageId: string) {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, WHATSAPP_SEND_KIND),
        eq(approvalRequests.consentMessageId, messageId),
        not(eq(approvalRequests.consentScope, "answer")),
      ),
    );
  return row?.n ?? 0;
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
  // ADR-0189: a draft made while sending was off turns it on when it is approved; it never waits for the switch. Once
  // approved, it goes out only while sending is still on: turned off again on the page, nothing leaves.
  if (!p?.allowSend && !(draft.enableSend && draft.state === "pending")) return "sending_off";
  if (!p) return "disconnected";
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
  const turnsOn = state === "pending" && draft.enableSend && !(await sendingOn(tx, draft.linkId));
  // ADR-0202: the card offers "Next time, send without asking" while sending is on and that switch is off.
  const wordsOff =
    state === "pending" && (await sendingOn(tx, draft.linkId)) && !(await byWordsOn(tx, draft.linkId));
  return PersonalSendDetail.parse({
    approvalId: approval.id,
    draftId: draft.id,
    // ADR-0189: the hash of what this view shows, so a press on a view that showed another effect is refused.
    actionHash:
      state === "pending" ? actionHash(WHATSAPP_SEND_KIND, await hashTuple(tx, draft)) : approval.actionHash,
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
      ...(turnsOn ? { turnsOnSending: true } : {}),
      ...(wordsOff ? { sendByWordsOff: true } : {}),
    },
  });
}

/** Whether "Allow sending after my approval" is on for this link now. */
async function sendingOn(tx: Tx, linkId: string) {
  const [p] = await tx
    .select({ allowSend: messagingPersonal.allowSend })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, linkId));
  return !!p?.allowSend;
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
    // ADR-0150, ADR-0189: everything the hash binds but the draft's own id: a yes under one card closes its twins.
    async sameAction(tx, row) {
      const draft = await load(tx, row);
      if (!draft) throw conflict("This draft is gone", "draft_gone");
      return (await hashTuple(tx, draft)).slice(1);
    },
    // ADR-0202: the person's words send it only when the judge reads that they ask for exactly this, now, and only
    // where nothing leaves the card to decide: sending and "Send when I ask in my chat" on, no warning that leaves doubt
    // about who receives it, no group that could be anyone, no same text that may already have arrived, and fewer
    // than three sent on this message. The rest of the proof (current message, once, per chat) is the approval's.
    judgedAlways: true,
    async judged(tx, row) {
      const draft = await load(tx, row);
      return draft?.state === "pending" ? judgedSend(tx, draft) : null;
    },
    async judgedHash(tx, row) {
      const draft = await load(tx, row);
      if (!draft) throw conflict("This draft is gone", "draft_gone");
      return actionHash(WHATSAPP_SEND_KIND, await actionAtoms(tx, draft));
    },
    // One send on words per message and chat: a second text to the same chat is the card's to decide.
    async consentKey(tx, row) {
      const draft = await load(tx, row);
      return draft?.chatId ?? row.resourceId;
    },
    async needsCard(tx, row) {
      const draft = await load(tx, row);
      if (!draft?.body || draft.state !== "pending" || draft.enableSend) return true;
      if (!(await byWordsOn(tx, draft.linkId)) || (await onlyByCard(tx, draft.chatId))) return true;
      const { warnings } = await recipient(tx, draft.chatId);
      if (
        warnings.some((w) => DOUBT.has(w) || w === "similar_name") ||
        (await groupInDoubt(tx, draft)) ||
        (await maybeSent(tx, draft)) ||
        (await sentRecently(tx, draft))
      )
        return true;
      // The message the judge read (its answer is proved to be about the claim's own message after this).
      const messageId = consentScope()?.checked?.messageId;
      return !messageId || (await sentOnWords(tx, messageId)) >= WORDS_PER_MESSAGE;
    },
    // ADR-0189: a yes typed under the card is a yes to what the card shows: the chat, its warnings and the whole
    // text, so only when the whole text fits on the card at once, never with a warning that leaves doubt about who receives it, a group that could
    // be anyone, or the same text to this chat that may already have arrived. Then only the tap counts.
    async answerable(tx, row) {
      const draft = await load(tx, row);
      if (!draft?.body || draft.state !== "pending") return false;
      const { warnings } = await recipient(tx, draft.chatId);
      if (
        warnings.some((w) => DOUBT.has(w)) ||
        (await groupInDoubt(tx, draft)) ||
        (await maybeSent(tx, draft))
      )
        return false;
      return wholeOnCard(draft.body);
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
      const turnsOn = draft.enableSend && !(await sendingOn(tx, draft.linkId));
      return {
        inlineDecision: false,
        warnings: [
          ...(turnsOn ? [WHATSAPP_RISK_SENTENCE[lang]] : []),
          ...((await maybeSent(tx, draft)) ? [COPY[lang].maybe_sent] : []),
          ...((await sentRecently(tx, draft)) ? [COPY[lang].already_sent] : []),
          COPY[lang].tainted,
          ...warnings.map((w) => COPY[lang][w]),
        ],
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
      if (draft.enableSend) {
        // ADR-0189: the page's own switch, at the revision read under its lock, audited as the owner's change.
        const l = await loadPersonalLink(tx, deciderUserId);
        const revision = l?.id === draft.linkId ? await settingsRevision(tx, l) : null;
        if (!l || revision === null) return { ok: false, code: "disconnected" };
        await applySettings(
          d,
          tx,
          l,
          deciderUserId,
          { expectedRevision: revision, allowSend: true },
          {
            approvalId: row.id,
          },
        );
      }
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
  /** ADR-0189: sending is off, so approving this draft also turns it on. */
  enableSend: boolean;
  /** Claims the tool call: called once the call is admitted, before anything is written. */
  admit: () => Promise<void>;
};
/**
 * `sent`: the same text to the same chat was already approved in this turn (ADR-0202: or for the same message, in a
 * retried turn), and its one send is queued or done; `onWords` says it went on the person's words. `sending`: this call
 * sent it on their words now (ADR-0202). Otherwise its card waits.
 */
export type ProposeResult =
  | { ok: true; approvalId: string; messageId: string; sent: boolean; onWords?: boolean; sending: boolean }
  | { ok: false; code: "too_many_pending" | "hidden_characters" };

/**
 * The draft route's send branch (the caller checked the chat; with sending off the draft also turns it on, ADR-0189).
 * Under one advisory lock per agent and owner: the same text to the same chat from the same turn returns its draft (a
 * lost answer, never a second send), at most 10 requests wait per agent and owner, an older waiting draft to that chat
 * from this conversation is replaced (a correction), and otherwise one draft row and one private request are made,
 * mirrored as a card in the turn's conversation. Runs in the owner's transaction. Null when this core has no send
 * kind (nothing is posted).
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
  // ADR-0202: a retried turn answers the same message: what it already sent there is the same send.
  const sameMessage = turn.messageId
    ? inArray(
        messagingPersonalDrafts.eventId,
        tx
          .select({ eventId: agentTurns.eventId })
          .from(agentTurns)
          .where(
            and(
              eq(agentTurns.messageId, turn.messageId),
              eq(agentTurns.conversationId, turn.conversationId),
              eq(agentTurns.agentId, turn.agentId),
            ),
          ),
      )
    : sql`false`;
  const SENT_STATES = ["queued", "attempting", "submitted", "unknown"] as const;
  const [same] = await tx
    .select({
      id: approvalRequests.id,
      messageId: approvalRequests.cardMessageId,
      state: messagingPersonalDrafts.state,
      consentScope: approvalRequests.consentScope,
    })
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
        eq(messagingPersonalDrafts.chatId, input.chatId),
        eq(messagingPersonalDrafts.digest, digest),
        or(
          and(
            eq(messagingPersonalDrafts.eventId, turn.eventId),
            eq(messagingPersonalDrafts.state, "pending"),
            eq(approvalRequests.status, "pending"),
            sql`${approvalRequests.expiresAt} > now()`,
          ),
          // ADR-0189: the same text to the same chat already approved in this turn is that one send, never a second.
          and(
            or(eq(messagingPersonalDrafts.eventId, turn.eventId), sameMessage),
            inArray(messagingPersonalDrafts.state, SENT_STATES),
          ),
        ),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  if (same?.messageId) {
    await input.admit();
    const sent = same.state !== "pending";
    return {
      ok: true,
      approvalId: same.id,
      messageId: same.messageId,
      sent,
      ...(sent && same.consentScope && same.consentScope !== "answer" ? { onWords: true } : {}),
      sending: false,
    };
  }
  await replaceOlder(tx, core, input);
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
      enableSend: input.enableSend,
    })
    .returning({ id: messagingPersonalDrafts.id });
  if (!draft) throw new Error("personal draft insert returned no row");
  // ADR-0189, ADR-0202: the owner's tap, a yes they type under the card (`answerable`), or their words when the judge
  // and every check of the kind agree (`needsCard`, `judgedAlways`) approve it; nothing else does.
  const made = await approvals.request(tx, {
    kind: WHATSAPP_SEND_KIND,
    resourceId: draft.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: turn.userId,
    eventId: turn.eventId,
    card: await cardTarget(tx, turn),
  });
  if (!made.cardMessageId) throw new Error("whatsapp.send card was not posted");
  return {
    ok: true,
    approvalId: made.id,
    messageId: made.cardMessageId,
    sent: false,
    sending: made.consented,
  };
}

/**
 * ADR-0202: what the judge reads about a WhatsApp the turn's call would send, before any claim (the model answers
 * outside a transaction). Bound to the action without the draft's own id, which does not exist yet; null when there is
 * nothing to judge (no claim, no send kind, a text with hidden characters, a chat the owner cannot recognise).
 */
export async function prepareSendCheck(
  tx: Tx,
  core: Core,
  p: { agentId: string; userId: string; linkId: string; chatId: string; text: string },
): Promise<PreparedStartCheck | null> {
  const approvals = services.get(core);
  // A group waits on its card (`onlyByCard`): nothing to ask either question.
  if (!approvals || hasHiddenCharacters(p.text) || (await onlyByCard(tx, p.chatId))) return null;
  const draft: SendAction = {
    ownerUserId: p.userId,
    chatId: p.chatId,
    // As `proposePersonalSend` stores every send draft.
    tainted: true,
    body: p.text,
    enableSend: !(await sendingOn(tx, p.linkId)),
    linkId: p.linkId,
  };
  const action = await judgedSend(tx, draft);
  if (!action) return null;
  return approvals.prepareStart(tx, {
    agentId: p.agentId,
    kind: WHATSAPP_SEND_KIND,
    atoms: await actionAtoms(tx, draft),
    action,
  });
}

/**
 * ADR-0189: a new draft to a chat replaces this agent's drafts to it that still wait from earlier turns of the same
 * conversation (the person corrected it, or moved on). Their text is erased and their requests close, as an edit closes
 * the one it replaces. Drafts of this same turn stay (several messages to one chat in one go), and so do those of other
 * conversations.
 */
async function replaceOlder(tx: Tx, core: Core, input: ProposeInput) {
  const older = await tx
    .update(messagingPersonalDrafts)
    .set({ state: "cancelled", body: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(messagingPersonalDrafts.linkId, input.linkId),
        eq(messagingPersonalDrafts.chatId, input.chatId),
        eq(messagingPersonalDrafts.agentId, input.turn.agentId),
        eq(messagingPersonalDrafts.ownerUserId, input.turn.userId),
        eq(messagingPersonalDrafts.state, "pending"),
        not(eq(messagingPersonalDrafts.eventId, input.turn.eventId)),
        inArray(
          messagingPersonalDrafts.eventId,
          tx
            .select({ eventId: agentTurns.eventId })
            .from(agentTurns)
            .where(eq(agentTurns.conversationId, input.turn.conversationId)),
        ),
      ),
    )
    .returning({ id: messagingPersonalDrafts.id });
  await closePurgedSends(
    tx,
    core,
    older.map((r) => r.id),
  );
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
