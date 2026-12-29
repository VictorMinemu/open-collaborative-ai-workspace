import {
  BUILTIN_TOOLS,
  namedIn,
  namesUnclear,
  ownWords,
  PERSON_REQUEST_FINAL,
  PERSON_REQUEST_LIMITS,
} from "@ocw/contracts";
import {
  agentChats,
  agentToolCalls,
  type agentTurns,
  messageCards,
  messages,
  orgMembers,
  personRequests,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import {
  approvalMeant,
  type ConsentProof,
  type Exchange,
  exchangeOf,
  outsideOf,
  proveConsent,
} from "../approval";
import { dictated, drafted, lasting } from "./person-request-words";

/**
 * ADR-0151 on ADR-0150's mechanism: the model judges what the person meant, the server proves the rest. The message is
 * theirs, current and in their private chat (`proveConsent`); it is about this colleague, whom it names or whose chat
 * it was written in; it can only be about this request; and what leaves are words they wrote or a draft they read.
 * No rule here reads a "no", a condition or a tone.
 * Another person's words, or an answer the agent wrote for one, prove nothing.
 */

type Turn = typeof agentTurns.$inferSelect;
type Request = typeof personRequests.$inferSelect;
export type Person = { userId: string; displayName: string };

export interface Said extends Exchange {
  proof: ConsentProof;
  /** Words from outside, a colleague's included, reached this chat: the model may have been led by them. */
  mixed: boolean;
  colleagues: Person[];
  /** The colleague this standing chat is about. */
  here: string | null;
  /** Something else reached the chat after the last thing the agent said: a yes may be about that. */
  interrupted: boolean;
  /** Whose answers arrived since the person's previous message. */
  answered: string[];
}

const PERSON_TURNS: ReadonlySet<string> = new Set(["mention", "reply_mode", "question_answer"]);
export const isPersonTurn = (turn: Turn) => PERSON_TURNS.has(turn.originKind) && !turn.privateKind;

/** Whether what the agent writes for this turn may have been led by outside words. */
export async function isMixed(tx: Tx, turn: Turn): Promise<boolean> {
  const outside = await outsideOf(tx, turn);
  // A scheduled run starts from its own instruction, not from what the chat holds.
  return outside === "turn" || (outside === "earlier" && isPersonTurn(turn));
}

export const colleaguesOf = (tx: Tx): Promise<Person[]> =>
  tx
    .select({ userId: orgMembers.userId, displayName: orgMembers.displayName })
    .from(orgMembers)
    .where(and(isNull(orgMembers.deactivatedAt), ne(orgMembers.userId, tenantOf(tx).userId ?? "")));

/** The colleague a standing chat is about; null in any other chat. */
export async function chatPerson(tx: Tx, turn: Turn): Promise<string | null> {
  const [chat] = await tx
    .select({ ref: agentChats.originRef })
    .from(agentChats)
    .where(
      and(
        eq(agentChats.conversationId, turn.conversationId),
        eq(agentChats.ownerUserId, turn.userId),
        eq(agentChats.originKind, "person"),
      ),
    );
  return chat?.ref ?? null;
}

/** What the person just said to their own agent, or null when this turn has no message that counts as theirs. */
export async function whatTheySaid(tx: Tx, turn: Turn): Promise<Said | null> {
  const proved = await proveConsent(tx, { eventId: turn.eventId, message: "current", scope: "once" });
  if (!proved.ok) return null;
  const { proof } = proved;
  const exchange = await exchangeOf(tx, proof);
  const answers = await tx
    .selectDistinct({ id: personRequests.recipientId })
    .from(messages)
    .innerJoin(personRequests, eq(sql`${personRequests.id}::text`, sql`${messages.originRef}::text`))
    .where(
      and(
        eq(messages.conversationId, turn.conversationId),
        eq(messages.originKind, "person_request"),
        eq(personRequests.senderId, turn.userId),
        gt(messages.seq, exchange.previous),
        lt(messages.seq, proof.seq),
      ),
    );
  return {
    ...exchange,
    proof,
    mixed: proof.outside !== "never",
    colleagues: await colleaguesOf(tx),
    here: await chatPerson(tx, turn),
    interrupted: await cameBetween(tx, turn, exchange.shown.at(-1)?.seq ?? proof.seq, proof.seq),
    answered: answers.map((a) => a.id),
  };
}

/** Whether anybody but the person posted between two messages, cards included. */
async function cameBetween(tx: Tx, turn: Turn, from: number, to: number): Promise<boolean> {
  const [hit] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, turn.conversationId),
        gt(messages.seq, from),
        lt(messages.seq, to),
        or(ne(messages.authorKind, "user"), ne(messages.authorId, turn.userId)),
      ),
    )
    .limit(1);
  return !!hit;
}

const idsIn = (said: Said, text: string) => new Set([...namedIn(text, said.colleagues)].map((p) => p.userId));
const only = (ids: ReadonlySet<string>, id: string) => ids.size === 1 && ids.has(id);

/**
 * Whether these words of the person are about this colleague: they name them; or they name nobody and were written in
 * the standing chat about them, or right after the agent named only them or brought their answer.
 */
export function aimedAt(said: Said, words: string, personId: string): boolean {
  const named = idsIn(said, words);
  if (named.size > 0) return named.has(personId);
  // A first name two people share is not the colleague of the chat.
  if (namesUnclear(words, said.colleagues)) return false;
  if (said.here) return said.here === personId;
  const recent = new Set(said.answered);
  for (const { text } of said.shown) for (const id of idsIn(said, text)) recent.add(id);
  return only(recent, personId);
}

/** Whether the person wrote about this colleague. */
export const isAbout = (said: Said, personId: string) => aimedAt(said, ownWords(said.said), personId);

/**
 * Whether outside words entered this very turn. A colleague's own message in the chat does not count: the rules here
 * are made for it.
 */
async function readOutside(tx: Tx, said: Said): Promise<boolean> {
  const { turn } = said.proof;
  if (turn.memberData || turn.sessionOutputRead) return true;
  const calls = await tx
    .selectDistinct({ tool: agentToolCalls.tool })
    .from(agentToolCalls)
    .where(and(eq(agentToolCalls.eventId, turn.eventId), eq(agentToolCalls.decision, "allowed")));
  const flags = turn.toolFlags as Record<string, { untrustedOutput?: boolean } | undefined>;
  const others = calls.filter((c) => c.tool !== BUILTIN_TOOLS.teammate);
  if (others.some((c) => flags[c.tool]?.untrustedOutput !== false)) return true;
  // What is left may only be a colleague's words: this chat, their answer in it, or the list of requests.
  return turn.tainted && !said.here && others.length === calls.length && !(await holdsAnswer(tx, turn));
}

/** A colleague's answer in the chat marks every later turn there. */
async function holdsAnswer(tx: Tx, turn: Turn): Promise<boolean> {
  const [hit] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, turn.conversationId), eq(messages.originKind, "person_request")))
    .limit(1);
  return !!hit;
}

/**
 * Whether the person's words may give this colleague standing permission. The model judges them. In a chat that holds a
 * colleague's text one yes must not become all of them, so there the message, or the agent's last question that it
 * answers, also has to speak of every request to come.
 */
export async function givesTrust(tx: Tx, said: Said, person: Person): Promise<boolean> {
  if (!isAbout(said, person.userId) || (await readOutside(tx, said))) return false;
  if (!said.mixed || lasting(ownWords(said.said), person.displayName)) return true;
  const asked =
    said.shown
      .at(-1)
      ?.text.match(/[^.!?\n]+\?/gu)
      ?.at(-1) ?? "";
  return (
    !said.interrupted &&
    lasting(asked, person.displayName) &&
    aimedAt({ ...said, shown: [] }, asked, person.userId)
  );
}

/**
 * What may leave in the person's name in a chat with outside words: their own, as typed, or the whole draft the agent
 * just showed them. Either way for the colleague they named, or the one the chat is about. Null = neither, so they have
 * to see it first.
 */
export function wordsToSend(said: Said, personId: string, text: string): string | null {
  const own = dictated(said.said, text);
  if (own && own.text.length <= PERSON_REQUEST_LIMITS.answerChars && isAbout(said, personId))
    return own.text.replace(/\p{L}/u, (c) => c.toUpperCase());
  const draft = said.interrupted ? null : drafted(said.shown.at(-1)?.text ?? "", text);
  if (!draft) return null;
  const reply = ownWords(said.said);
  const named = idsIn(said, reply);
  if (named.size > 0 ? !named.has(personId) : namesUnclear(reply, said.colleagues)) return null;
  const header = idsIn(said, draft.before);
  if (header.size > 0) return only(header, personId) ? draft.text : null;
  return said.here === personId && !namesUnclear(draft.before, said.colleagues) ? draft.text : null;
}

const R = personRequests;

/**
 * Whether the message can only be about this request. Its card was there before they wrote, and since then that
 * colleague sent nothing else, answered nothing and took nothing back. When the message does not name them, no other
 * card, approval or question of the agent may stand in between either. The colleague chooses what arrives and when, and
 * the model picks the id and what it asks: neither may decide what a "yes" was about.
 */
export async function isTheOneMeant(tx: Tx, said: Said, row: Request): Promise<boolean> {
  if (!row.cardMessageId) return false;
  const { proof } = said;
  const [card] = await tx
    .select({ conversationId: messages.conversationId, seq: messages.seq })
    .from(messages)
    .where(eq(messages.id, row.cardMessageId));
  if (!card) return false;
  const same = card.conversationId === proof.turn.conversationId;
  // Within one chat the order is `seq`; a time is when a transaction began.
  if (same && card.seq >= proof.seq) return false;
  const names = (text: string) => only(idsIn(said, text), row.senderId);
  const named = idsIn(said, ownWords(said.said)).has(row.senderId);
  if ((!named || said.here) && (await approvalMeant(tx, proof))) return false;
  if (!named) {
    if (said.shown.some((m) => m.asks && !names(m.text))) return false;
    // In another chat, the agent has to have spoken of them.
    if (!same && !said.shown.some((m) => names(m.text))) return false;
    const [other] = await tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(messageCards, eq(messageCards.messageId, messages.id))
      .where(
        and(
          eq(messages.conversationId, proof.turn.conversationId),
          isNull(messages.deletedAt),
          gt(messages.seq, same ? card.seq : said.previous),
          lt(messages.seq, proof.seq),
        ),
      )
      .limit(1);
    if (other) return false;
  }
  const posted = (id: string | typeof R.cardMessageId) =>
    sql`(select w.created_at from app.messages w where w.id = ${id})`;
  const [late] = same
    ? []
    : await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(eq(messages.id, row.cardMessageId), sql`${messages.createdAt} >= ${posted(proof.messageId)}`),
        );
  if (late) return false;
  const [rival] = await tx
    .select({ id: R.id })
    .from(R)
    .where(
      or(
        and(
          eq(R.recipientId, row.recipientId),
          eq(R.senderId, row.senderId),
          ne(R.id, row.id),
          isNotNull(R.cardMessageId),
          or(
            notInArray(R.phase, [...PERSON_REQUEST_FINAL]),
            and(eq(R.phase, "noted"), sql`${posted(R.cardMessageId)} >= ${posted(row.cardMessageId)}`),
            and(eq(R.phase, "withdrawn"), sql`${R.updatedAt} >= ${posted(row.cardMessageId)}`),
            and(ne(R.phase, "noted"), sql`${R.updatedAt} >= ${posted(proof.messageId)}`),
          ),
        ),
        // What they answered the person since.
        and(
          eq(R.recipientId, row.senderId),
          eq(R.senderId, row.recipientId),
          inArray(R.phase, ["answered", "declined"]),
          sql`${R.updatedAt} >= ${posted(row.cardMessageId)}`,
        ),
      ),
    )
    .limit(1);
  return !rival;
}

/** Whether a colleague's request also waits for a word of this person and these texts name that colleague. */
export async function colleagueWaits(tx: Tx, texts: readonly string[]): Promise<boolean> {
  const { userId } = tenantOf(tx);
  if (!userId) return false;
  const waiting = await tx
    .selectDistinct({ id: R.senderId })
    .from(R)
    .where(
      and(eq(R.recipientId, userId), inArray(R.phase, ["waiting", "review"]), isNotNull(R.cardMessageId)),
    );
  if (!waiting.length) return false;
  const named = namedIn(texts.join("\n"), await colleaguesOf(tx));
  return [...named].some((p) => waiting.some((w) => w.id === p.userId));
}
