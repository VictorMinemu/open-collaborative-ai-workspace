import {
  BUILTIN_TOOLS,
  capabilityKindOf,
  WHATSAPP_DRAFT_FLAGS,
  WHATSAPP_LIMITS,
  WHATSAPP_MESSAGE_KINDS_V1,
  WHATSAPP_READ_FLAGS,
  WHATSAPP_RISK_SENTENCE,
  WHATSAPP_SENTENCES,
  WHATSAPP_VIEW_HEADER,
  type WhatsAppChatView,
  type WhatsAppDraftAction,
  WhatsAppDraftRequest,
  WhatsAppDraftResponse,
  type WhatsAppMessageView,
  type WhatsAppReadAction,
  WhatsAppReadRequest,
  WhatsAppReadResponse,
  type WhatsAppReadStatus,
  type WhatsAppRefusal,
} from "@ocw/contracts";
import {
  agents,
  agentToolCalls,
  agentTurns,
  automations,
  conversationMembers,
  conversations,
  messagingPersonal,
  messagingPersonalChats,
  messagingPersonalMessages,
  type Tx,
} from "@ocw/db";
import { and, count, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { personalFollowUpOf, type WhatsAppOffer, whatsappOffer } from "../bot-capabilities/whatsapp-offer";
import { personTimeZone } from "../identity";
import {
  listAllowedChats,
  listChatNames,
  readMessages,
  readNew,
  readRecent,
  readStatus,
  searchMessages,
} from "../messaging/personal-read";
import { chatNamed, proposePersonalSend } from "../messaging/personal-send";
import { loadPersonalLink, personalAccess, requestPersonalSync } from "../messaging/personal-state";
import {
  PersonalBusy,
  PersonalNotCaughtUp,
  PersonalWindowEnded,
  resumable,
  syncableLink,
} from "../messaging/personal-window";
import type { PermissionService } from "../organization";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";
import { lockWhatsAppCards, openWhatsAppCard, postWhatsAppCard, updateWhatsAppCard } from "./whatsapp-card";

/**
 * Phase 34 (D-03, PWA-06): `POST /agent-channel/v1/whatsapp/read` (and, below, `/whatsapp/draft`). Shaped like
 * context read: the turn's human is resolved user-less, then every step runs in that human's own tenant transaction, so
 * the owner-only policies of the personal tables apply. Each call re-decides the offer from the stored turn
 * (`whatsappOffer`), the access and the link; reads are claimed with untrusted output (the server taints the turn), at
 * most 10 per turn and 32 KiB per answer, and audited with ids and counts only: never a chat name, a query, a JID, a
 * number or message text.
 */

const READ = BUILTIN_TOOLS.whatsappRead;
const DRAFT = BUILTIN_TOOLS.whatsappDraft;
/** Room for the answer's envelope (action, flags, sizes) inside the 32 KiB limit. */
const ENVELOPE_BYTES = 2_048;
const ANSWER_BUDGET = WHATSAPP_LIMITS.answerBytes - ENVELOPE_BYTES;
/**
 * ADR-0201: a link last synced longer ago than this gets a sync window on an owner's read (the read waits for it), and
 * one requested on any read. Two minutes: a burst of questions shares one window, a later question sees new messages.
 */
export const STALE_MS = 2 * 60_000;
/**
 * How long an owner's read waits, outside any transaction, for the link's sync window to catch up before it reads.
 * The plugin gives one call 35 s; this leaves room for the window to open and for the read itself. A window that is
 * already open and caught up answers at once; one window serves every question of a burst (`PersonalWindows.ready`).
 */
export const FRESH_WAIT_MS = 20_000;
/** Attention reasons after which only linking again brings new messages (ADR-0196: the only time to say so). */
const RELINK = new Set<string>(["logout", "replaced", "no_device_slot"]);
/** Link states of a link that works: offering it again answers `already_linked`. */
const WORKING = new Set<string>(["syncing", "connected", "paused"]);
/** Link states whose synced rows can be read (`attention` keeps what was synced until it is fixed or disconnected). */
const READABLE = new Set<string>(["syncing", "connected", "paused", "attention"]);

/** Opens (or joins) the link's sync window and resolves once its worker has caught up; rejects after `timeoutMs`. */
export type PersonalReady = (
  ref: { organizationId: string; linkId: string },
  timeoutMs: number,
) => Promise<void>;
type Deps = { core: Core; perms: PermissionService; ready?: PersonalReady | undefined };
const unknown = () => notFound("Turn not found", "unknown_turn");
const refusal = (code: WhatsAppRefusal) => ({ ok: false as const, code, sentence: WHATSAPP_SENTENCES[code] });

/** The plugin's view (`WHATSAPP_VIEW_HEADER`): 1 before ADR-0190, 2 since, 3 with `action_unavailable` and freshness. */
export type View = 1 | 2 | 3;
function viewOf(header: string | string[] | undefined): View {
  return header === "3" ? 3 : header === "2" ? 2 : 1;
}

/**
 * An action this turn does not offer. The sentence names the actions that do work here, so the agent uses one of them
 * instead of telling its owner the chat is not theirs. A plugin from before view 3 only knows the older codes: it gets
 * the same sentence under `not_owner_turn`.
 */
function actionUnavailable(view: View, actions: readonly string[]) {
  const sentence = actions.length
    ? `${WHATSAPP_SENTENCES.action_unavailable} Actions that work here: ${actions.join(", ")}.`
    : WHATSAPP_SENTENCES.action_unavailable;
  return {
    ok: false as const,
    code: (view >= 3 ? "action_unavailable" : "not_owner_turn") as WhatsAppRefusal,
    sentence,
  };
}
/** The read actions of an offer as the agent calls them (`chats` without names says its scope). */
function readActionWords(actions: readonly WhatsAppReadAction[], chatNames: boolean) {
  return actions.map((a) => (a === "chats" && !chatNames ? "chats (scope allowed)" : a));
}
const draftActionWords = (actions: readonly WhatsAppDraftAction[]) => [...actions];

/** Where the link stands, for the view-3 status: never `relink` unless only linking again helps (ADR-0196). */
function linkState(l: NonNullable<Awaited<ReturnType<typeof loadPersonalLink>>>): WhatsAppReadStatus["link"] {
  if (l.status === "paused") return "paused";
  if (l.status !== "attention") return "connected";
  if (resumable(l)) return "reconnecting";
  return RELINK.has(l.reason ?? "") ? "relink" : "attention";
}

/** The turn's human, read user-less (the turn row is the organization's); null = unknown turn (audited). */
async function turnHuman(
  core: Core,
  cell: CellPrincipal,
  p: { eventId: string; agentId: string },
  tool: string,
) {
  return core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
    const [owner] = await tx
      .select({ userId: agentTurns.userId })
      .from(agentTurns)
      .where(and(eq(agentTurns.eventId, p.eventId), eq(agentTurns.agentId, p.agentId)));
    if (!owner)
      await auditUnknownTurn(tx, core, {
        cell,
        tool,
        reason: "unknown_turn",
        metadata: { eventId: p.eventId, agentId: p.agentId },
      });
    return owner?.userId ?? null;
  });
}

/** The live turn under its row lock (Stop, completion and concurrent reads have one order), or null (audited). */
export async function lockedTurn(
  tx: Tx,
  core: Core,
  cell: CellPrincipal,
  p: { eventId: string; agentId: string },
  tool: string,
): Promise<AgentTurnRow | null> {
  const [locked] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.eventId, p.eventId),
        eq(agentTurns.agentId, p.agentId),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.doneAt),
      ),
    )
    .for("update");
  const turn = locked ? await liveTurn(tx, core, p) : null;
  if (!turn)
    await auditUnknownTurn(tx, core, {
      cell,
      tool,
      reason: "unknown_turn",
      metadata: { eventId: p.eventId, agentId: p.agentId },
    });
  return turn;
}

/** `dm` when the turn's conversation is a private chat with exactly one human (the DM or an agent chat). */
async function scopeKindOf(tx: Tx, conversationId: string): Promise<string> {
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv || capabilityKindOf(conv.kind) !== "dm") return conv?.kind ?? "unknown";
  const [row] = await tx
    .select({ humans: count() })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.memberKind, "user")),
    );
  return Number(row?.humans ?? 0) === 1 ? "dm" : "dm_shared";
}

/**
 * Where a call stands, decided again from the stored turn: the refusal for the access or the link, or the offer and the
 * link. In the turn's human's transaction (`tx`), which is what makes the link and its rows the owner's.
 */
export async function whatsappTurnState(
  tx: Tx,
  d: Deps,
  turn: AgentTurnRow,
): Promise<
  | { ok: false; code: WhatsAppRefusal }
  | {
      ok: true;
      offer: WhatsAppOffer;
      link: NonNullable<Awaited<ReturnType<typeof loadPersonalLink>>> | null;
      /** The turn answers the owner's own message (not a follow-up run or item). */
      owner: boolean;
    }
> {
  const [agent] = await tx
    .select({ scope: agents.scope, ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.id, turn.agentId), isNull(agents.deletedAt)))
    .limit(1);
  const access = await personalAccess(d, tx, turn.userId);
  if (!access.ok) return { ok: false, code: "not_enabled" };
  const link = await loadPersonalLink(tx, turn.userId);
  const ownerMessage =
    turn.originKind === "question_answer"
      ? !!turn.originRef
      : (turn.originKind === "mention" || turn.originKind === "reply_mode") && !turn.originRef;
  const run = turn.originKind === "automation" && turn.originRef ? turn.originRef : null;
  const item = turn.originKind === "automation_item" && turn.originRef ? turn.originRef : null;
  const source = run ?? item;
  const followUp = source
    ? await personalFollowUpOf(tx, { automationId: source, humanUserId: turn.userId })
    : null;
  const offer = whatsappOffer({
    personalOwner: agent?.scope === "personal" && agent.ownerUserId === turn.userId,
    humanIsOwner: true,
    scopeKind: await scopeKindOf(tx, turn.conversationId),
    ownerMessage,
    unattended: !ownerMessage,
    chain: !!(turn.chainId || turn.answeringHopId || turn.returningHopId || turn.chainDepth > 0),
    invoked: false,
    importReview: false,
    automationSource: run ? followUp : null,
    itemOfPersonalAutomation: !!item && followUp === "personal_whatsapp",
    access: "ok",
    link: link ? { status: link.status } : null,
  });
  return { ok: true, offer, link, owner: ownerMessage };
}

const sizeOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** Whole messages, in order, while the serialized answer stays inside the budget. */
function fit(messages: WhatsAppMessageView[], budget = ANSWER_BUDGET) {
  const kept: WhatsAppMessageView[] = [];
  let bytes = 2;
  for (const m of messages) {
    const size = sizeOf(m) + 1;
    if (bytes + size > budget) break;
    bytes += size;
    kept.push(m);
  }
  return { kept, cut: kept.length < messages.length };
}

type ReadAnswer = {
  chats: WhatsAppChatView[];
  messages: WhatsAppMessageView[];
  more: boolean;
  nextCursor: number | null;
};

/**
 * ADR-0190: a plugin that sends `WHATSAPP_VIEW_HEADER: 2` reads every kind and the link's status. One from before
 * it accepts only the four older kinds and no status: a voice note, sticker or other item reaches it as a `file`
 * without text, which it accepts.
 */
function olderView(m: WhatsAppMessageView): WhatsAppMessageView {
  return (WHATSAPP_MESSAGE_KINDS_V1 as readonly string[]).includes(m.kind)
    ? m
    : { ...m, kind: "file", text: "" };
}

/** What an owner's read waited for: up to when the stored messages are complete, and whether a sync is still going. */
type Fresh = { currentAt: string | null; syncing: boolean };

const lastSyncOf = async (tx: Tx, linkId: string) => {
  const [personal] = await tx
    .select({ lastSyncAt: messagingPersonal.lastSyncAt })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, linkId))
    .limit(1);
  return personal?.lastSyncAt ? new Date(personal.lastSyncAt).toISOString() : null;
};
/** ADR-0201: undecrypted incoming messages its owner was not told yet (the owner's own row). */
const untoldOf = async (tx: Tx, linkId: string) => {
  const [row] = await tx
    .select({ n: messagingPersonal.undecryptedUntold })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, linkId))
    .limit(1);
  return row?.n ?? 0;
};
const stale = (lastSyncAt: string | null) =>
  Date.now() - (lastSyncAt ? Date.parse(lastSyncAt) : 0) > STALE_MS;

/**
 * Before an owner's read: when the link's last sync is stale, its sync window is opened (or joined) and the read waits,
 * at most `FRESH_WAIT_MS` and with no transaction or turn lock held, for the worker to deliver what WhatsApp queued.
 * Null when nothing was waited for (not the owner's own turn, an action this turn does not offer, a link that cannot
 * sync, a recent sync, or no controller in this process). The read then decides everything again under its own lock.
 */
async function catchUp(
  d: Deps,
  cell: CellPrincipal,
  p: WhatsAppReadRequest,
  userId: string,
  signal?: AbortSignal,
): Promise<Fresh | null> {
  const { core, ready } = d;
  if (!ready) return null;
  const plan = await core.db.withTenant({ organizationId: cell.organizationId, userId }, async (tx) => {
    const turn = await liveTurn(tx, core, p);
    if (!turn?.tools.includes(READ)) return null;
    const state = await whatsappTurnState(tx, d, turn);
    if (!state.ok || !state.owner || !state.link || !syncableLink(state.link)) return null;
    // ADR-0201: a paused link is not read ("agents stop reading"): no window, the answer says it is paused.
    if (state.link.status === "paused") return null;
    if (!state.offer.readActions.includes(p.action)) return null;
    const lastSyncAt = await lastSyncOf(tx, state.link.id);
    return stale(lastSyncAt) ? { linkId: state.link.id, lastSyncAt } : null;
  });
  if (!plan) return null;
  // A Stop (or any caller that hangs up) ends the wait at once: the cell aborts its request, the socket closes.
  let fail: (e: Error) => void = () => {};
  const gone = new Promise<never>((_, reject) => {
    fail = reject;
  });
  gone.catch(() => {});
  const onAbort = () => fail(new Error("aborted"));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const waited = ready({ organizationId: cell.organizationId, linkId: plan.linkId }, FRESH_WAIT_MS);
    waited.catch(() => {});
    await Promise.race([waited, gone]);
    return { currentAt: new Date().toISOString(), syncing: false };
  } catch (error) {
    // Nobody waits any more: nothing is read or claimed (the window, opened or joined, goes on by itself).
    if (signal?.aborted) throw unknown();
    // Not caught up in time, no free worker slot yet, or a window that ended before it caught up (another follows):
    // still syncing, complete up to the last finished sync. Anything else (denied, skipped, no window) is no sync at
    // all: the answer says up to when it is complete and where the link stands, never "more may come".
    const going =
      error instanceof PersonalNotCaughtUp ||
      error instanceof PersonalBusy ||
      error instanceof PersonalWindowEnded;
    return { currentAt: plan.lastSyncAt, syncing: going };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function read(
  tx: Tx,
  d: Deps,
  cell: CellPrincipal,
  p: WhatsAppReadRequest,
  view: View = 1,
  fresh: Fresh | null = null,
): Promise<WhatsAppReadResponse | null> {
  const { core } = d;
  const { eventId, agentId } = p;
  const turn = await lockedTurn(tx, core, cell, p, READ);
  // Answered 404 outside the transaction, so the unknown-turn audit is kept.
  if (!turn) return null;
  const claim = (reason: WhatsAppRefusal | null) =>
    claimToolCall(tx, core, {
      cell,
      turn,
      tool: READ,
      flags: WHATSAPP_READ_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason,
      // The fixed action word on every call, refused ones included (never a chat, a query or a time).
      metadata: { action: p.action },
      // Counted on its own budget below (10 per turn), never against the turn's cap of 8.
      uncapped: true,
    });
  const refuse = async (code: WhatsAppRefusal) => {
    await claim(code);
    return refusal(code);
  };
  if (!turn.tools.includes(READ)) return refuse("not_owner_turn");
  const state = await whatsappTurnState(tx, d, turn);
  if (!state.ok) return refuse(state.code);
  const { offer, link, owner } = state;
  if (!link || !READABLE.has(link.status)) return refuse("not_linked");
  const lastSyncAt = await lastSyncOf(tx, link.id);
  // A stale link gets a sync window before anything is read, so even a refused or empty read starts the catch-up and
  // the next question finds what WhatsApp queued (one job per link and reason at a time: `requestPersonalSync`).
  const syncIfStale = async () => {
    // ADR-0201: a paused link is not synced by a question.
    if (stale(lastSyncAt) && link.status !== "paused")
      await requestPersonalSync(d, tx, {
        organizationId: cell.organizationId,
        linkId: link.id,
        reason: "read",
      });
  };
  const unavailable = async () => {
    await syncIfStale();
    await claim("action_unavailable");
    return actionUnavailable(view, readActionWords(offer.readActions, offer.chatNames));
  };
  // No read at all in this turn (another automation's run, a shared chat): genuinely not the owner's.
  if (!offer.readActions.length) return refuse("not_owner_turn");
  if (!offer.readActions.includes(p.action)) return unavailable();
  if (p.action === "chats" && p.scope === "names" && !offer.chatNames) return unavailable();
  const [reads] = await tx
    .select({ n: count() })
    .from(agentToolCalls)
    .where(
      and(
        eq(agentToolCalls.eventId, eventId),
        eq(agentToolCalls.tool, READ),
        eq(agentToolCalls.decision, "allowed"),
      ),
    );
  if (Number(reads?.n ?? 0) >= WHATSAPP_LIMITS.readsPerTurn) return refuse("read_limit");
  await syncIfStale();

  let answer: ReadAnswer;
  if (p.action === "chats") {
    if (p.scope === "allowed") {
      const page = await listAllowedChats(tx, { linkId: link.id, cursor: p.cursor });
      answer = { chats: page.chats, messages: [], more: page.more, nextCursor: page.nextCursor };
    } else {
      const page = await listChatNames(tx, { linkId: link.id, filter: "all", cursor: p.cursor });
      // `WhatsAppChatView` is strict: the picker's own fields stay with the picker.
      const views = page.chats.map(({ chatRef, name, group, allowed, lastAt }) => ({
        chatRef,
        name,
        group,
        allowed,
        lastAt,
      }));
      answer = { chats: views, messages: [], more: page.nextCursor !== null, nextCursor: page.nextCursor };
    }
  } else if (p.action === "new" && owner) {
    // The owner asking what arrived: every allowed chat, newest first; no follow-up cursor is read or moved.
    const page = await readRecent(tx, { linkId: link.id, since: p.since, limit: p.limit });
    const { kept, cut } = fit(page.messages);
    answer = { chats: [], messages: kept, more: page.more || cut, nextCursor: null };
  } else if (p.action === "new") {
    const [auto] = turn.originRef
      ? await tx
          .select({ createdAt: automations.createdAt })
          .from(automations)
          .where(eq(automations.id, turn.originRef))
          .limit(1)
      : [];
    if (!auto || !turn.originRef) return refuse("not_owner_turn");
    const page = await readNew(tx, {
      automationId: turn.originRef,
      linkId: link.id,
      createdAt: auto.createdAt,
      limit: p.limit,
      maxBytes: ANSWER_BUDGET,
    });
    answer = { chats: [], messages: page.messages, more: page.more, nextCursor: null };
  } else {
    const page =
      p.action === "read"
        ? await readMessages(tx, { linkId: link.id, chatRef: p.chatRef, before: p.before, limit: p.limit })
        : await searchMessages(tx, { linkId: link.id, query: p.query, chatRef: p.chatRef, limit: p.limit });
    if (!page.ok) return refuse(page.code);
    const { kept, cut } = fit(page.messages);
    answer = { chats: [], messages: kept, more: page.more || cut, nextCursor: null };
  }

  const claimed = await claim(null);
  // A turn stopped between the lock and the claim: roll everything back (a follow-up's cursors included).
  if (!claimed.allowed) throw unknown();
  const bytes = Math.min(
    sizeOf({ chats: answer.chats, messages: answer.messages }),
    WHATSAPP_LIMITS.answerBytes,
  );
  const chatCount =
    p.action === "chats" ? answer.chats.length : new Set(answer.messages.map((m) => m.chatRef)).size;
  await core.audit.record(tx, {
    ...cellAuditBase(cell),
    action: "messaging.personal_read",
    actorKind: "agent",
    actorId: agentId,
    agentId,
    userId: turn.userId,
    resourceType: "agent_turn",
    resourceId: eventId,
    result: "success",
    metadata: {
      turnEventId: eventId,
      action: p.action,
      chats: chatCount,
      messages: answer.messages.length,
      bytes,
      // Whether this read waited for a sync, and whether that sync had caught up (no time, no content).
      ...(fresh ? { waited: true, caughtUp: !fresh.syncing } : {}),
    },
  });
  if (view === 1)
    return {
      ok: true,
      action: p.action,
      ...answer,
      messages: answer.messages.map(olderView),
      bytes,
      untrusted: true,
    };
  const status = await readStatus(tx, link.id);
  // ADR-0201: the time is said in the owner's own zone when they set one (never a guess from the server's).
  const timeZone = view >= 3 && status ? await personTimeZone(tx, turn.userId) : null;
  const state3 = linkState(link);
  // ADR-0201: incoming messages its workers could not decrypt since the owner was last told, in the owner's own turns
  // only. A number: which chat they came from is not known, so they are never placed in a chat.
  const undecrypted = view >= 3 && owner && status ? await untoldOf(tx, link.id) : 0;
  // Told in this answer, so it comes off in its own transaction: it commits with the answer or not at all. Relative, so
  // any a window stored meanwhile stay counted for the next question.
  if (undecrypted > 0)
    await tx
      .update(messagingPersonal)
      .set({
        undecryptedUntold: sql`greatest(0, ${messagingPersonal.undecryptedUntold} - ${undecrypted})`,
        updatedAt: sql`now()`,
      })
      .where(eq(messagingPersonal.linkId, link.id));
  const extra: Partial<WhatsAppReadStatus> =
    view >= 3
      ? {
          // Up to when what was read is complete: now when this read waited and the sync caught up, else the last
          // finished sync. A link still syncing for the first time says so, never "no messages". Only a connected link
          // syncs: a paused one or one in attention says where it stands, never "more may come".
          currentAt: fresh ? fresh.currentAt : lastSyncAt,
          syncing: (fresh ? fresh.syncing : link.status === "syncing") && state3 === "connected",
          link: state3,
          ...(timeZone && timeZone.length <= 64 ? { timeZone } : {}),
          ...(undecrypted > 0 ? { undecrypted } : {}),
        }
      : {};
  return {
    ok: true,
    action: p.action,
    ...answer,
    bytes,
    untrusted: true,
    ...(status ? { status: { ...status, ...extra } } : {}),
  };
}

const POSTED_SENTENCE = "The WhatsApp card is in this chat for your owner to decide. Nothing was sent.";
const SEND_CARD_SENTENCE =
  "The draft is in a card in this chat for your owner to review. Nothing is sent unless they approve it there.";
/** ADR-0189: sending is off. The card turns it on and sends; the agent tells the risk before the owner agrees. */
const SEND_OFF_SENTENCE = `Sending is off; nothing was sent. The card turns it on and sends this. Tell your owner, in their language: "${WHATSAPP_RISK_SENTENCE.en}"`;
/** ADR-0189: quoting needs the quoted author's WhatsApp id, which Tandem does not keep; the reply is a new message. */
const NOT_QUOTED = " It goes as a new message, not a quoted reply.";
/** The same text to the same chat in this turn, already approved on its card: the same send, never a second one. */
const ALREADY_SENTENCE =
  "Your owner already approved this message to this chat on its card. It is the same send: do not send it again.";
/**
 * Every sentence a draft answer can carry, with the reply note when it applies. A plugin from before ADR-0189 parses
 * them with its own contract, at most 300 characters, so none may be longer (`personal-whatsapp.test.ts`).
 */
export const DRAFT_SENTENCES = [
  POSTED_SENTENCE,
  SEND_CARD_SENTENCE,
  SEND_OFF_SENTENCE,
  ALREADY_SENTENCE,
].flatMap((s) => [s, s + NOT_QUOTED]);

/** Whether `chatRef` is a chat of the link the agent may read now (scope `all`, or `chosen` and chosen). */
async function allowedChat(tx: Tx, linkId: string, chatRef: string) {
  const [row] = await tx
    .select({ id: messagingPersonalChats.id })
    .from(messagingPersonalChats)
    .innerJoin(
      messagingPersonal,
      and(
        eq(messagingPersonal.linkId, messagingPersonalChats.linkId),
        eq(messagingPersonal.ownerUserId, messagingPersonalChats.ownerUserId),
      ),
    )
    .where(
      and(
        eq(messagingPersonalChats.linkId, linkId),
        eq(messagingPersonalChats.id, chatRef),
        or(
          eq(messagingPersonal.scope, "all"),
          and(eq(messagingPersonal.scope, "chosen"), eq(messagingPersonalChats.allowed, true)),
        ),
      ),
    )
    .limit(1);
  return !!row;
}

/** A visible message of that chat (the quoted message of a reply). */
async function visibleMessageOf(tx: Tx, linkId: string, chatRef: string, messageRef: string) {
  const [row] = await tx
    .select({ id: messagingPersonalMessages.id })
    .from(messagingPersonalMessages)
    .where(
      and(
        eq(messagingPersonalMessages.linkId, linkId),
        eq(messagingPersonalMessages.chatId, chatRef),
        eq(messagingPersonalMessages.id, messageRef),
        gt(messagingPersonalMessages.expiresAt, sql`now()`),
        isNull(messagingPersonalMessages.revokedAt),
      ),
    )
    .limit(1);
  return !!row;
}

async function draftCall(
  tx: Tx,
  d: Deps,
  cell: CellPrincipal,
  p: WhatsAppDraftRequest,
  view: View = 1,
): Promise<WhatsAppDraftResponse | null> {
  const { core } = d;
  const turn = await lockedTurn(tx, core, cell, p, DRAFT);
  if (!turn) return null;
  const claim = (reason: WhatsAppRefusal | null) =>
    claimToolCall(tx, core, {
      cell,
      turn,
      tool: DRAFT,
      flags: WHATSAPP_DRAFT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason,
      metadata: { action: p.action },
      // D-03: drafting follows a read, so a tainted turn may still draft (the owner sees every word; nothing is sent),
      // exactly like `ocw_profile_propose`.
      ...(turn.tainted ? { outsideContent: true } : {}),
    });
  const refuse = async (code: WhatsAppRefusal) => {
    await claim(code);
    return refusal(code);
  };
  if (!turn.tools.includes(DRAFT)) return refuse("not_owner_turn");
  const state = await whatsappTurnState(tx, d, turn);
  if (!state.ok) return refuse(state.code);
  const { offer, link } = state;
  const readable = !!link && READABLE.has(link.status);
  const unavailable = async () => {
    // No draft at all in this turn: genuinely not the owner's.
    if (!offer.draftActions.length) return refuse("not_owner_turn");
    await claim("action_unavailable");
    return actionUnavailable(view, draftActionWords(offer.draftActions));
  };
  if (p.action === "offer_link") {
    if (!offer.draftActions.includes("offer_link")) return unavailable();
    if (link && WORKING.has(link.status)) return refuse("already_linked");
  } else {
    if (!readable) return refuse("not_linked");
    if (!offer.draftActions.includes(p.action)) return unavailable();
  }
  if (!link && p.action !== "offer_link") return refuse("not_linked");

  if (p.action === "reply") {
    if (!link) return refuse("not_linked");
    // ADR-0189: a chat named by the owner is found here, so the model reads nothing from WhatsApp to send to it.
    let chatId: string;
    if (p.to !== undefined) {
      const named = await chatNamed(tx, link.id, p.to);
      if (!named.ok) return refuse(named.code);
      chatId = named.chatId;
    } else if (p.chatRef && (await allowedChat(tx, link.id, p.chatRef))) chatId = p.chatRef;
    else return refuse("chat_not_allowed");
    if (p.replyTo && !(await visibleMessageOf(tx, link.id, chatId, p.replyTo))) return refuse("expired");
    const admit = async () => {
      const claimed = await claim(null);
      if (!claimed.allowed) throw unknown();
    };
    const [settings] = await tx
      .select({ allowSend: messagingPersonal.allowSend })
      .from(messagingPersonal)
      .where(eq(messagingPersonal.linkId, link.id));
    // 34-16 (D-03): the draft becomes one private, hash-bound `whatsapp.send` card only the owner decides, by a tap or
    // a yes typed under it (ADR-0189), never by the call. With sending off, the same card also turns it on.
    const enableSend = !settings?.allowSend;
    const proposed = await proposePersonalSend(tx, core, {
      turn: {
        eventId: turn.eventId,
        agentId: turn.agentId,
        userId: turn.userId,
        conversationId: turn.conversationId,
        messageId: turn.messageId,
        tainted: turn.tainted,
      },
      linkId: link.id,
      chatId,
      text: p.text,
      enableSend,
      admit,
    });
    if (proposed && !proposed.ok) return refuse(proposed.code);
    if (!proposed) await admit();
    await auditDraft(tx, core, cell, turn, { action: "reply", chats: 1, chars: [...p.text].length });
    const quote = p.replyTo ? NOT_QUOTED : "";
    if (proposed)
      return {
        ok: true,
        status: "card_posted",
        messageId: proposed.messageId,
        sentence:
          (proposed.sent ? ALREADY_SENTENCE : enableSend ? SEND_OFF_SENTENCE : SEND_CARD_SENTENCE) + quote,
      };
    // No send kind on this core (sending is not wired): nothing is posted or sent; the agent shows the draft in chat.
    return { ok: true, status: "draft_only", text: p.text, sentence: WHATSAPP_SENTENCES.send_disabled };
  }

  if (p.action === "propose_chats") {
    if (!link) return refuse("not_linked");
    const [owned] = await tx
      .select({ n: count() })
      .from(messagingPersonalChats)
      .where(and(eq(messagingPersonalChats.linkId, link.id), inArray(messagingPersonalChats.id, p.chatRefs)));
    if (Number(owned?.n ?? 0) !== p.chatRefs.length) return refuse("chat_not_allowed");
    const claimed = await claim(null);
    if (!claimed.allowed) throw unknown();
    // Suggestions only: nothing becomes readable until the member saves their choice (plan 15).
    await tx
      .update(messagingPersonal)
      .set({ suggested: p.chatRefs, updatedAt: sql`now()` })
      .where(eq(messagingPersonal.linkId, link.id));
    await lockWhatsAppCards(tx, turn.conversationId);
    const open = await openWhatsAppCard(tx, turn.conversationId, turn.userId);
    let messageId: string | null = open?.messageId ?? null;
    if (open) await updateWhatsAppCard(tx, core, { messageId: open.messageId, state: "choosing" });
    else messageId = await postWhatsAppCard(tx, core, turn, "choosing");
    if (!messageId) throw unknown();
    await auditDraft(tx, core, cell, turn, { action: "propose_chats", chats: p.chatRefs.length });
    return { ok: true, status: "card_posted", messageId, sentence: POSTED_SENTENCE };
  }

  const claimed = await claim(null);
  if (!claimed.allowed) throw unknown();
  const messageId = await postWhatsAppCard(tx, core, turn, "offer");
  if (!messageId) throw unknown();
  await auditDraft(tx, core, cell, turn, { action: "offer_link", chats: 0 });
  return { ok: true, status: "card_posted", messageId, sentence: POSTED_SENTENCE };
}

/** One `messaging.personal_draft` audit: the action and counts only, never the text or a chat. */
async function auditDraft(
  tx: Tx,
  core: Core,
  cell: CellPrincipal,
  turn: AgentTurnRow,
  m: { action: "reply" | "propose_chats" | "offer_link"; chats: number; chars?: number },
) {
  await core.audit.record(tx, {
    ...cellAuditBase(cell),
    action: "messaging.personal_draft",
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: turn.userId,
    resourceType: "agent_turn",
    resourceId: turn.eventId,
    result: "success",
    metadata: { turnEventId: turn.eventId, ...m },
  });
}

/**
 * One `ocw_whatsapp_read` call: the turn's human (user-less), then, outside any transaction, the bounded wait for a stale
 * link's sync window (owner turns only), then the decision and the read in the human's own transaction.
 */
export async function whatsappReadCall(
  d: Deps,
  cell: CellPrincipal,
  body: WhatsAppReadRequest,
  view: View,
  signal?: AbortSignal,
): Promise<WhatsAppReadResponse> {
  const userId = await turnHuman(d.core, cell, body, READ);
  if (!userId) throw unknown();
  const fresh = await catchUp(d, cell, body, userId, signal);
  const result = await d.core.db.withTenant({ organizationId: cell.organizationId, userId }, (tx) =>
    read(tx, d, cell, body, view, fresh),
  );
  if (!result) throw unknown();
  return result;
}

export function registerPersonalWhatsAppRoutes(app: App, d: Deps) {
  const { core } = d;
  app.post(
    "/whatsapp/read",
    {
      config: { authz: "cell" },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        body: WhatsAppReadRequest,
        response: { 200: WhatsAppReadResponse },
      },
    },
    async (req, reply) => {
      // ADR-0201: the cell aborts its request on a Stop; the closed socket ends a fresh read's wait at once.
      const gone = new AbortController();
      const abort = () => gone.abort();
      reply.raw.once("close", abort);
      try {
        return await whatsappReadCall(
          d,
          cellOf(req),
          req.body,
          viewOf(req.headers[WHATSAPP_VIEW_HEADER]),
          gone.signal,
        );
      } finally {
        reply.raw.off("close", abort);
      }
    },
  );
  app.post(
    "/whatsapp/draft",
    {
      config: { authz: "cell" },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        body: WhatsAppDraftRequest,
        response: { 200: WhatsAppDraftResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const userId = await turnHuman(core, cell, req.body, DRAFT);
      if (!userId) throw unknown();
      const view = viewOf(req.headers[WHATSAPP_VIEW_HEADER]);
      const result = await core.db.withTenant({ organizationId: cell.organizationId, userId }, (tx) =>
        draftCall(tx, d, cell, req.body, view),
      );
      if (!result) throw unknown();
      return result;
    },
  );
}
