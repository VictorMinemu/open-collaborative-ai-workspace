import { AsyncLocalStorage } from "node:async_hooks";
import {
  BUILTIN_TOOLS,
  CHAT_CONSENT_HEADER,
  CHAT_CONSENT_MAX_ACTIONS,
  CHAT_CONSENT_MAX_AGE_HOURS,
  type ChatConsentClaim,
  type ChatConsentRefusal,
  type ChatConsentScope,
  canonicalJson,
  isPrivateBotChat,
  parseChatConsent,
  socialSiteOf,
  WORK_SESSION_FILE_TOOL_NAMES,
} from "@ocw/contracts";
import {
  agents,
  agentToolCalls,
  agentTurns,
  approvalRequests,
  attachments,
  botChatQueue,
  browserSigninRequests,
  conversationMembers,
  conversations,
  messageCards,
  messages,
  orgMembers,
  type Tx,
  tenantOf,
  toolCallApprovals,
  transferOrigins,
} from "@ocw/db";
import { and, count, desc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { getDomain, getDomainWithoutSuffix } from "tldts";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import {
  blockShown,
  contentShown,
  correctsTargets,
  ownWords,
  publicationShown,
  type Said,
  type TargetEvidence,
  type TargetLevel,
  targetsVerified,
  valuesShown,
  visibleText,
} from "./consent-targets";
import type { StartChecked } from "./start-check";

/**
 * ADR-0150: the server's half of permission given in the chat. The agent's model judged that the person agreed and
 * names the message; everything here is a fact read from the database about that message and the turn. A claim only
 * ever replaces the tap of the person themselves on a request they may decide alone.
 */

interface ConsentScope {
  claim: ChatConsentClaim;
  /** The request's own arguments, for the destination check and the replay digest. */
  args: Record<string, unknown>;
  route: string;
  /** ADR-0181: what the model answered about this call's action, before the call was claimed. */
  checked?: StartChecked;
  /** What the response tells the plugin. */
  outcome: string | null;
}

const scopes = new AsyncLocalStorage<ConsentScope>();

/** The claim of the request being served; null outside an agent-channel call that carries one. */
export const consentScope = (): ConsentScope | null => scopes.getStore() ?? null;

/** Serves one call under a claim (the hook below, and tests). */
export async function underConsent<T>(
  input: Pick<ConsentScope, "claim" | "args" | "route">,
  fn: () => Promise<T>,
): Promise<{ result: T; outcome: string | null }> {
  const store: ConsentScope = { ...input, outcome: null };
  const result = await scopes.run(store, fn);
  return { result, outcome: store.outcome };
}

/** ADR-0181: binds the model's answer to the call being served. Without a claim there is nothing to bind. */
export function bindStartCheck(checked: StartChecked | null): void {
  const scope = scopes.getStore();
  if (scope && checked) scope.checked = checked;
}

export function reportConsent(outcome: { applied: string | null } | { card: ChatConsentRefusal }): void {
  const scope = scopes.getStore();
  // One call is one action. The first answer about it stands, except that a refusal never hides an applied one.
  if (scope && (!scope.outcome || "applied" in outcome))
    scope.outcome = "applied" in outcome ? `applied;${outcome.applied ?? ""}` : `card;${outcome.card}`;
}

/**
 * Reads the claim after the body is parsed and validated (`preHandler`), so the event it names must be the body's own.
 * A malformed claim is no claim: the card appears as before.
 */
export function registerChatConsent(scope: App): void {
  scope.addHook("preHandler", (req, reply, done) => {
    const claim = parseChatConsent(req.headers[CHAT_CONSENT_HEADER]);
    const body = req.body as Record<string, unknown> | null | undefined;
    if (
      !claim ||
      req.cell?.privateTurn ||
      !body ||
      typeof body !== "object" ||
      body.eventId !== claim.eventId
    )
      return done();
    const { eventId: _event, agentId: _agent, toolCallId: _call, ...args } = body;
    const store: ConsentScope = { claim, args, route: req.routeOptions.url ?? req.url, outcome: null };
    (reply as unknown as { chatConsent?: ConsentScope }).chatConsent = store;
    scopes.run(store, done);
  });
  scope.addHook("onSend", async (_req, reply) => {
    const store = (reply as unknown as { chatConsent?: ConsentScope }).chatConsent;
    if (store?.outcome) reply.header(CHAT_CONSENT_HEADER, store.outcome);
  });
}

type Turn = typeof agentTurns.$inferSelect;

export interface ConsentProof {
  turn: Turn;
  messageId: string;
  seq: number;
  scope: ChatConsentScope;
  /** The message is what this turn received, not an earlier one a series still counts on. */
  current: boolean;
  /** Outside content reached this chat's agent in this turn or an earlier one. */
  outside: "never" | "earlier" | "turn";
  /** ADR-0181: `turn` only by marks it started with; it read nothing from outside itself. */
  inherited: boolean;
}

export type Proved = { ok: true; proof: ConsentProof } | { ok: false; reason: ChatConsentRefusal };
const no = (reason: ChatConsentRefusal): Proved => ({ ok: false, reason });

const PERSON_TURNS: ReadonlySet<string> = new Set(["mention", "reply_mode", "question_answer"]);
export const APP_CLIENTS: ReadonlySet<string> = new Set(["web", "desktop", "mobile"]);

/** Serializes the actions one message approves, so the cap and the replay check are exact. */
export async function lockConsentMessage(tx: Tx, messageId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`chat_consent:${tenantOf(tx).organizationId}:${messageId}`}, 0))`,
  );
}

/** The last message the agent received in this turn: one that joined the running turn, else the one that started it. */
async function currentMessage(tx: Tx, turn: Turn): Promise<string> {
  const [joined] = await tx
    .select({ id: messages.id })
    .from(botChatQueue)
    .innerJoin(messages, eq(messages.id, botChatQueue.messageId))
    .where(and(eq(botChatQueue.intoEventId, turn.eventId), eq(botChatQueue.state, "steered")))
    .orderBy(desc(messages.seq))
    .limit(1);
  return joined?.id ?? turn.messageId;
}

/**
 * Proves the claim: a live turn with its person waiting, in the private chat of their own personal agent, and a message
 * that person wrote there from an open app session. Read in a transaction opened as that person.
 */
export async function proveConsent(tx: Tx, claim: ChatConsentClaim): Promise<Proved> {
  const { userId } = tenantOf(tx);
  if (!userId) return no("turn");
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.eventId, claim.eventId))
    .for("update");
  if (
    !turn ||
    turn.userId !== userId ||
    turn.stoppedAt ||
    turn.doneAt ||
    turn.privateKind ||
    turn.taskId ||
    turn.chainId ||
    turn.returningHopId ||
    !PERSON_TURNS.has(turn.originKind)
  )
    return no("turn");
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, turn.agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, userId),
        ne(agents.status, "disabled"),
        isNull(agents.deletedAt),
      ),
    );
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId));
  const humans = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, turn.conversationId),
        eq(conversationMembers.memberKind, "user"),
      ),
    );
  if (!agent || !conv || !isPrivateBotChat(conv.kind) || humans.length !== 1 || humans[0]?.id !== userId)
    return no("turn");

  const joined = await currentMessage(tx, turn);
  const messageId = claim.message === "current" ? joined : claim.message;
  await lockConsentMessage(tx, messageId);
  const [message] = await tx
    .select({
      seq: messages.seq,
      body: messages.body,
      clientKind: messages.clientKind,
      originKind: messages.originKind,
      turnEventId: messages.turnEventId,
      systemEvent: messages.systemEvent,
      transferred: transferOrigins.id,
      // A tagged decision after the message withdraws it: the person said no since.
      withdrawn: sql<boolean>`exists (
        select 1 from ${approvalRequests} d join ${messages} c on c.id = d.card_message_id
         where d.status = 'denied' and d.decided_by = ${userId} and c.conversation_id = ${turn.conversationId}
           and d.decided_at > ${messages.createdAt} and d.consent_message_id is distinct from ${messages.id})`,
      // Whatever they wrote since: for one action after this message, for a series after what this turn received.
      latest: sql<boolean>`not exists (
        select 1 from app.messages n where n.conversation_id = ${turn.conversationId} and n.author_kind = 'user'
           and n.author_id = ${userId} and n.deleted_at is null
           and n.seq > ${claim.scope === "once" ? messages.seq : sql`(select j.seq from app.messages j where j.id = ${joined})`})`,
    })
    .from(messages)
    .leftJoin(transferOrigins, eq(transferOrigins.messageId, messages.id))
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.conversationId, turn.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, userId),
        gt(messages.createdAt, sql`now() - make_interval(hours => ${CHAT_CONSENT_MAX_AGE_HOURS})`),
      ),
    );
  if (
    !message ||
    !APP_CLIENTS.has(message.clientKind ?? "") ||
    (message.originKind && message.originKind !== "question_answer") ||
    message.turnEventId ||
    message.systemEvent ||
    message.transferred ||
    message.withdrawn ||
    !ownWords(message.body) ||
    // A later "wait" must be able to stop it, also one the agent has not read yet.
    !message.latest
  )
    return no("message");
  // Not edited or deleted, and the app session that sent it is still open.
  const current = await tx.execute(sql`select app.delegation_message_current(${messageId}::uuid) as ok`);
  if (current.rows[0]?.ok !== true) return no("message");

  const [spent] = await tx
    .select({ n: count() })
    .from(approvalRequests)
    .where(eq(approvalRequests.consentMessageId, messageId));
  if ((spent?.n ?? 0) >= CHAT_CONSENT_MAX_ACTIONS) return no("used");

  return {
    ok: true,
    proof: {
      turn,
      messageId,
      seq: message.seq,
      scope: claim.scope,
      current: messageId === joined,
      outside: await outsideOf(tx, turn),
      inherited: turn.taintInherited,
    },
  };
}

/** Whether outside content reached this chat's agent. */
export async function outsideOf(tx: Tx, turn: Turn): Promise<ConsentProof["outside"]> {
  if (turn.tainted || turn.memberData || turn.sessionOutputRead) return "turn";
  // The model keeps what it read in earlier turns, although the mark does not carry over.
  const [before] = await tx
    .select({
      any: sql<boolean>`coalesce(bool_or(${agentTurns.tainted} or ${agentTurns.memberData} or ${agentTurns.sessionOutputRead}), false)`,
    })
    .from(agentTurns)
    .where(and(eq(agentTurns.conversationId, turn.conversationId), eq(agentTurns.agentId, turn.agentId)));
  return before?.any ? "earlier" : "never";
}

/**
 * The same message never approves the same action twice, and one that answered a waiting card was about that card, not
 * about another action of its kind. `corrected`: a no was already checked by `corrects`.
 */
export async function consentUsed(
  tx: Tx,
  messageId: string,
  kind: string,
  digest: string,
  corrected = false,
): Promise<boolean> {
  const [used] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.consentMessageId, messageId),
        eq(approvalRequests.kind, kind),
        corrected ? ne(approvalRequests.status, "denied") : undefined,
        or(eq(approvalRequests.consentDigest, digest), eq(approvalRequests.consentScope, "answer")),
      ),
    )
    .limit(1);
  return !!used;
}

/** The action as the agent asked for it, without row ids. */
export const scopeDigest = (scope: ConsentScope, kind: string): string =>
  sha256Hex(canonicalJson({ kind, route: scope.route, args: scope.args }));

const APPROVED_RECIPIENT_DAYS = 180;
const EMAILS = /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** What the agent wrote between the person's previous message and the one that gives permission, oldest first. */
export async function agentSaid(
  tx: Tx,
  p: ConsentProof,
  previous: number,
  keep: "oldest" | "newest" = "oldest",
) {
  const rows = await tx
    .select({
      seq: messages.seq,
      body: messages.body,
      // ADR-0151: a colleague's words, or an answer the agent wrote for them. They prove nothing for the owner.
      colleague: sql<boolean>`(${messages.originKind} is not distinct from 'person_request' or exists (
        select 1 from app.agent_turns t where t.event_id = ${messages.turnEventId} and t.origin_kind = 'person_request'))`,
    })
    .from(messages)
    .leftJoin(messageCards, eq(messageCards.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        eq(messages.authorKind, "agent"),
        eq(messages.authorId, p.turn.agentId),
        isNull(messages.deletedAt),
        // A card hides its message text, and an edit may be newer than the person's answer. A question shows its text.
        or(isNull(messageCards.messageId), eq(messageCards.kind, "question")),
        or(isNull(messages.editedAt), eq(messageCards.kind, "question")),
        gt(messages.seq, previous),
        lt(messages.seq, p.seq),
      ),
    )
    .orderBy(keep === "newest" ? desc(messages.seq) : messages.seq)
    .limit(20);
  return keep === "newest" ? rows.reverse() : rows;
}

export interface Exchange {
  /** The message that gives permission, as typed. */
  said: string;
  /** Where the person's previous message stands (0 = this is the first). */
  previous: number;
  /** What the agent told them in between. `text` is what the page surely showed; empty for a colleague's words. */
  shown: { seq: number; text: string; asks: boolean }[];
}

/** The person's message and what it answers. */
export async function exchangeOf(tx: Tx, p: ConsentProof): Promise<Exchange> {
  const own = await tx
    .select({ seq: messages.seq, body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, p.turn.userId),
        lte(messages.seq, p.seq),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(2);
  const previous = own.find((m) => m.seq < p.seq)?.seq ?? 0;
  return {
    said: own.find((m) => m.seq === p.seq)?.body ?? "",
    previous,
    shown: (await agentSaid(tx, p, previous)).map((m) => ({
      seq: m.seq,
      text: m.colleague ? "" : visibleText(m.body),
      asks: /[?¿]/u.test(m.body),
    })),
  };
}

/** Whether an approval card waits in this chat since before the message, or the message already answered one. */
export async function approvalMeant(tx: Tx, p: ConsentProof): Promise<boolean> {
  const [hit] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .leftJoin(messages, eq(messages.id, approvalRequests.cardMessageId))
    .where(
      or(
        eq(approvalRequests.consentMessageId, p.messageId),
        and(
          eq(approvalRequests.status, "pending"),
          sql`${approvalRequests.expiresAt} > clock_timestamp()`,
          eq(messages.conversationId, p.turn.conversationId),
          isNull(messages.deletedAt),
          lt(messages.seq, p.seq),
        ),
      ),
    )
    .limit(1);
  return !!hit;
}

/**
 * What the person wrote, saw and approved before: the only places a destination may come from. `now`: only the message
 * itself and what the agent wrote just before it.
 */
async function evidenceFor(tx: Tx, p: ConsentProof, when?: "now"): Promise<TargetEvidence> {
  const { conversationId, userId } = p.turn;
  const recent = gt(messages.createdAt, sql`now() - make_interval(hours => ${CHAT_CONSENT_MAX_AGE_HOURS})`);
  const written = await tx
    .select({ seq: messages.seq, body: messages.body, originKind: messages.originKind })
    .from(messages)
    .leftJoin(transferOrigins, eq(transferOrigins.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, userId),
        inArray(messages.clientKind, [...APP_CLIENTS]),
        isNull(messages.turnEventId),
        isNull(messages.systemEvent),
        isNull(messages.deletedAt),
        isNull(messages.editedAt),
        isNull(transferOrigins.id),
        recent,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(100);
  const previous = written.find((m) => m.seq < p.seq)?.seq ?? 0;
  // An answer to a question may be a choice the agent worded: the person read it, but did not write it.
  const said = when ? written.filter((m) => m.seq === p.seq) : written;
  const own = said.filter((m) => m.originKind === null);
  const chosen = said.filter((m) => m.originKind !== null);
  const seen = (await agentSaid(tx, p, previous)).filter((m) => !m.colleague);
  const people = await tx
    .select({ id: orgMembers.userId, email: orgMembers.email, name: orgMembers.displayName })
    .from(orgMembers)
    .where(isNull(orgMembers.deactivatedAt))
    .limit(5000);
  const before = await tx
    .select({ args: toolCallApprovals.argumentsCanonical })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, "tool.call"),
        eq(approvalRequests.status, "applied"),
        eq(approvalRequests.requestedForUserId, userId),
        eq(approvalRequests.decidedBy, userId),
        gt(approvalRequests.decidedAt, sql`now() - make_interval(days => ${APPROVED_RECIPIENT_DAYS})`),
        sql`${toolCallApprovals.argumentsCanonical} like '%@%'`,
      ),
    )
    .orderBy(desc(approvalRequests.decidedAt))
    .limit(500);
  const approved = new Set(before.flatMap((r) => recipientEmails(JSON.parse(r.args))));
  const self = people.find((m) => m.id === userId)?.email;
  return {
    // ADR-0189: "this message" is only what they wrote in it, never their own address.
    own: [...own.map((m) => m.body), ...(self && !when ? [self] : [])],
    seen: [...seen, ...chosen].map((m) => m.body),
    people: [
      ...people.flatMap((m) => (m.email ? [{ email: m.email, names: [m.name] }] : [])),
      ...[...approved].map((email) => ({ email, names: [email.split("@")[0] ?? ""], derived: true })),
    ],
  };
}

/** Whether the person wrote or read this whole text, once outside content reached the chat. */
export async function textShown(tx: Tx, p: ConsentProof, args: unknown, when?: "now"): Promise<boolean> {
  if (p.outside === "never") return true;
  return (!when || p.current) && contentShown(args, await evidenceFor(tx, p, when));
}

/** Whether the agent showed exactly this, as code, just before the message this turn received. */
export async function exactlyShown(tx: Tx, p: ConsentProof, text: string): Promise<boolean> {
  return p.current && blockShown(text, (await evidenceFor(tx, p, "now")).seen);
}

/** ADR-0167: whether the person wrote this publication's text, or read it in the chat, whole and in one message. */
export async function publicationRead(tx: Tx, p: ConsentProof, text: string): Promise<boolean> {
  const { said } = await exchangeOf(tx, p);
  return publicationShown(text, said, await evidenceFor(tx, p), p.outside === "turn");
}

/**
 * ADR-0167: whether the person means each of these files: they sent it with this message or the one before, the agent
 * showed it to them in between, or the agent named it there and no other file here has that name.
 */
export async function filesGiven(tx: Tx, p: ConsentProof, ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const { previous, shown } = await exchangeOf(tx, p);
  const colleague = new Set(shown.filter((m) => m.text === "").map((m) => m.seq));
  const rows = await tx
    .select({
      id: attachments.id,
      name: attachments.filename,
      seq: messages.seq,
      by: messages.authorKind,
      author: messages.authorId,
    })
    .from(attachments)
    .innerJoin(messages, eq(messages.id, attachments.messageId))
    .leftJoin(transferOrigins, eq(transferOrigins.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        isNull(messages.deletedAt),
        isNull(transferOrigins.id),
        lte(messages.seq, p.seq),
        sql`${attachments.filename} in (select a.filename from app.attachments a where ${inArray(sql`a.id`, [...ids])})`,
      ),
    );
  return ids.every((id) => {
    const file = rows.find((r) => r.id === id);
    if (!file) return false;
    if (file.by === "agent")
      return file.author === p.turn.agentId && file.seq > previous && !colleague.has(file.seq);
    if (file.by !== "user" || file.author !== p.turn.userId) return false;
    if (file.seq >= previous) return true;
    const alone = rows.every((r) => r.id === id || r.name !== file.name);
    return alone && shown.some((m) => m.text.includes(file.name));
  });
}

/** ADR-0167: what this message already let the agent publish. */
export async function publishedWith(tx: Tx, p: ConsentProof): Promise<Record<string, unknown>[]> {
  const rows = await tx
    .select({ args: toolCallApprovals.argumentsCanonical })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.consentMessageId, p.messageId),
        eq(toolCallApprovals.tool, BUILTIN_TOOLS.browserAct),
      ),
    );
  return rows
    .map((r) => JSON.parse(r.args) as Record<string, unknown>)
    .filter((args) => args.action === "publish");
}

/**
 * ADR-0161: whether the person wrote, or was shown, every one of these values. `now` (ADR-0189): in this message or
 * what the agent showed just before it.
 */
export async function valuesSaid(tx: Tx, p: ConsentProof, said: Said, when?: "now"): Promise<boolean> {
  return said.length === 0 || valuesShown(said, await evidenceFor(tx, p, when));
}

/** ADR-0189: what the person read and wrote for this message: their words in it and what the agent showed before it. */
export async function textsNow(tx: Tx, p: ConsentProof): Promise<string[]> {
  const e = await evidenceFor(tx, p, "now");
  return [...e.own.map(ownWords), ...e.seen.map(visibleText)];
}

const fold = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const says = (text: string, name: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}@._+-])${fold(name).replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")}(?![\\p{L}\\p{N}@_+-])`,
    "u",
  ).test(text);

/**
 * ADR-0166: whether the person said that this action goes out from `chosen`, one of their `accounts` of the service.
 * Their own message counts first; if it names no account, the agent's message right before it. The text that settles it
 * must name that account and no other. A name the call itself carries (a recipient) proves nothing for `chosen`, and
 * never hides another account.
 */
export async function accountNamed(
  tx: Tx,
  p: ConsentProof,
  chosen: string,
  accounts: ReadonlyArray<{ accountId: string; label: string; address?: string | null | undefined }>,
  args: unknown,
): Promise<boolean> {
  const [message] = await tx
    .select({ body: messages.body })
    .from(messages)
    .where(eq(messages.id, p.messageId))
    .limit(1);
  const [before] = await tx
    .select({
      body: messages.body,
      authorKind: messages.authorKind,
      authorId: messages.authorId,
      editedAt: messages.editedAt,
      card: messageCards.kind,
    })
    .from(messages)
    .leftJoin(messageCards, eq(messageCards.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        lt(messages.seq, p.seq),
        isNull(messages.deletedAt),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(1);
  // What the person could read, as in `evidenceFor`: a card hides its text, and an edit may be newer than the answer.
  const read =
    before?.authorKind === "agent" &&
    before.authorId === p.turn.agentId &&
    (before.card === "question" || (before.card === null && before.editedAt === null));
  const carried = fold(JSON.stringify(args) ?? "");
  for (const text of [ownWords(message?.body ?? ""), read ? visibleText(before.body) : ""].map(fold)) {
    const namesIn = (a: (typeof accounts)[number]) =>
      [a.label, a.address].filter((n): n is string => !!n && says(text, n));
    const named = accounts.filter((a) => namesIn(a).length > 0);
    const [only] = named;
    if (only)
      return (
        named.length === 1 &&
        only.accountId === chosen &&
        namesIn(only).some((n) => !carried.includes(fold(n)))
      );
  }
  return false;
}

const domains = { allowPrivateDomains: true };
const HOSTS = /(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}/gu;

/**
 * Whether the person named this site: its host, or the name people use for it ("holded" for app.holded.com). A name
 * alone fits any domain that contains it, so it only counts for a site the person signed in to. `answered`: what the
 * agent told them right before counts too, as the site of a publication they then agreed to (ADR-0167).
 */
export async function personNamed(tx: Tx, p: ConsentProof, host: string, answered = false): Promise<boolean> {
  const { own, seen } = await evidenceFor(tx, p);
  const words = [...own.map(ownWords), ...(answered ? seen.map(visibleText) : [])]
    .join("\n")
    .normalize("NFKC");
  const said = words.toLowerCase();
  const bare = host
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");
  const domain = getDomain(bare, domains);
  const hosts = (said.match(HOSTS) ?? []).map((h) => h.replace(/^www\./, ""));
  if (hosts.includes(bare) || (domain && hosts.includes(domain))) return true;
  const name = getDomainWithoutSuffix(bare, domains);
  const social = socialSiteOf(bare);
  const called =
    social?.names.some((n) => says(fold(said), n)) ||
    social?.exactNames?.some((n) => words.split(/[^\p{L}\p{N}@.-]+/u).includes(n));
  const named = !!name && name.length >= 3 && said.split(/[^\p{L}\p{N}-]+/u).includes(name);
  if (!domain || !(called || named)) return false;
  const signedIn = await tx
    .selectDistinct({ host: browserSigninRequests.host })
    .from(browserSigninRequests)
    .where(
      and(
        eq(browserSigninRequests.requesterUserId, p.turn.userId),
        eq(browserSigninRequests.status, "signed_in"),
      ),
    )
    .limit(500);
  return signedIn.some((r) => getDomain(r.host, domains) === domain);
}

/**
 * Whether this message can only be about this card: it is the one card posted since the person last wrote, and the
 * message has approved nothing yet.
 */
export async function answersOnly(tx: Tx, p: ConsentProof, approvalId: string): Promise<boolean> {
  const [previous] = await tx
    .select({ seq: messages.seq })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, p.turn.userId),
        lt(messages.seq, p.seq),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(1);
  const shown = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(messages, eq(messages.id, approvalRequests.cardMessageId))
    .where(
      and(
        eq(messages.conversationId, p.turn.conversationId),
        eq(approvalRequests.status, "pending"),
        gt(messages.seq, previous?.seq ?? 0),
        lt(messages.seq, p.seq),
      ),
    )
    .limit(2);
  if (shown.length !== 1 || shown[0]?.id !== approvalId) return false;
  const [spent] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(eq(approvalRequests.consentMessageId, p.messageId))
    .limit(1);
  return !spent;
}

/** Addresses in a destination field of an approved call. One in its text was never the recipient. */
function recipientEmails(value: unknown, key = ""): string[] {
  if (typeof value === "string")
    return /(?:^|_)(?:to|cc|bcc|recipients?|emails?|address|attendees?|invitees?|guests?)(?:_|$)/i.test(key)
      ? (value.toLowerCase().match(EMAILS) ?? [])
      : [];
  if (Array.isArray(value)) return value.flatMap((v) => recipientEmails(v, key));
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([k, v]) =>
      recipientEmails(v, k.replace(/([a-z0-9])([A-Z])/g, "$1_$2")),
    );
  return [];
}

/** Whether a call after a no is the correction that same message asks for. */
export async function corrects(
  tx: Tx,
  p: ConsentProof,
  args: unknown,
  declined: readonly unknown[],
): Promise<boolean> {
  const [message] = await tx
    .select({ body: messages.body })
    .from(messages)
    .where(eq(messages.id, p.messageId));
  if (!message) return false;
  const { people } = await evidenceFor(tx, p);
  return correctsTargets(args, declined, message.body, people);
}

/** Whether every destination in `args` is the person's own, once outside content reached the chat. */
export async function destinationsAllowed(
  tx: Tx,
  p: ConsentProof,
  args: unknown,
  level: TargetLevel,
): Promise<boolean> {
  return p.outside === "never" || targetsVerified(args, await evidenceFor(tx, p), level);
}

/**
 * Whether the only outside content of the turn, or of the whole chat, is the one Work Zone session a change is about.
 * `ocw_work_zone_read` records the session it opened on its claim, and a wake names its session as the turn's origin. Any
 * other reader, a second session, signed-in data or a mark nothing here explains disqualifies it.
 */
export async function readOnlySession(
  tx: Tx,
  turn: Turn,
  workSessionId: string | undefined,
  within: "turn" | "chat" = "turn",
): Promise<boolean> {
  if (!workSessionId || turn.tainted || turn.memberData) return false;
  const marked = await tx
    .select({
      eventId: agentTurns.eventId,
      other: sql<boolean>`${agentTurns.tainted} or ${agentTurns.memberData}`,
      woke: sql<
        string | null
      >`case when ${agentTurns.originKind} = 'work_session' then ${agentTurns.originRef} end`,
    })
    .from(agentTurns)
    .where(
      within === "turn"
        ? eq(agentTurns.eventId, turn.eventId)
        : and(
            eq(agentTurns.conversationId, turn.conversationId),
            eq(agentTurns.agentId, turn.agentId),
            or(agentTurns.tainted, agentTurns.memberData, agentTurns.sessionOutputRead),
          ),
    );
  if (marked.length === 0 || marked.some((t) => t.other)) return false;
  const zone = BUILTIN_TOOLS.workZoneSessions;
  const reads = await tx
    .selectDistinct({
      eventId: agentToolCalls.eventId,
      tool: agentToolCalls.tool,
      target: agentToolCalls.target,
    })
    .from(agentToolCalls)
    .where(
      and(
        inArray(
          agentToolCalls.eventId,
          marked.map((t) => t.eventId),
        ),
        eq(agentToolCalls.decision, "allowed"),
        inArray(agentToolCalls.tool, [zone, BUILTIN_TOOLS.workSessionRead, ...WORK_SESSION_FILE_TOOL_NAMES]),
      ),
    );
  return marked.every((t) => {
    // Listing sessions names no session and shows none of their output.
    const opened = reads.filter((r) => r.eventId === t.eventId && (r.tool !== zone || r.target !== null));
    return (
      (t.woke !== null || opened.length > 0) &&
      (t.woke === null || t.woke === workSessionId) &&
      opened.every((r) => r.tool === zone && r.target === workSessionId)
    );
  });
}
