import {
  CHAT_CONSENT_MAX_AGE_HOURS,
  canonicalJson,
  hasHiddenCharacters,
  isPrivateBotChat,
  START_CHECK_LIMITS as LIMITS,
  PickCheckInput,
  readWidget,
  StartCheckInput,
  type StartCheckReason,
} from "@ocw/contracts";
import {
  approvalRequests,
  auditEvents,
  conversations,
  messages,
  type Tx,
  transferOrigins,
  workZoneProposals,
} from "@ocw/db";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, type SQL, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { APP_CLIENTS, agentSaid, type ConsentProof } from "./chat-consent";
import { ownWords, visibleText } from "./consent-targets";

/**
 * ADR-0181: after outside content reached a chat, a separate model reads whether the person's own words ask for exactly
 * one action (ADR-0202: in every chat for a WhatsApp send). This file builds what it reads, from the database only, and the digest that ties the answer to it. Tool
 * results, pages, files and a colleague's words are never part of it.
 */

/** One action a person's words may start, named as they would see it. */
export interface JudgedStart {
  kind?: never;
  project: string;
  device: string;
  runtime: string;
  order: string;
  /** Whether the card shows the order whole. */
  shownWhole: boolean;
  others: readonly { project: string; device: string }[];
}

/** ADR-0202: one WhatsApp the person's words may send, named as they would see it. */
export interface JudgedSend {
  kind: "whatsapp";
  chat: string;
  group: boolean;
  /** The whole text, exactly as it would go out. */
  text: string;
  /** Whether the card shows the text whole. */
  shownWhole: boolean;
  /**
   * The names of the other chats of the same kind (allowed or not) that hold the chosen name as whole words or are held
   * by it (`strong`), and the rest that share a word with it (`weak`). Only the second question reads them (`pickOf`).
   */
  strong: readonly string[];
  weak: readonly string[];
}

export type JudgedAction = JudgedStart | JudgedSend;

/** What the model reads as proposed, or null when it must not be judged (too long, or hiding characters). */
function proposedOf(action: JudgedAction) {
  const words = action.kind === "whatsapp" ? action.text : action.order;
  const max = action.kind === "whatsapp" ? LIMITS.textChars : LIMITS.orderChars;
  // What a reader cannot see, nobody agreed to; and nobody reads this much in a chat.
  if (words.length > max || hasHiddenCharacters(words)) return null;
  if (action.kind === "whatsapp")
    return {
      proposed: {
        action: "send_whatsapp" as const,
        chat: action.chat,
        group: action.group,
        text: action.text,
      },
    };
  return {
    proposed: {
      project: action.project,
      device: action.device,
      runtime: action.runtime,
      order: action.order,
    },
    other_projects: action.others.slice(0, LIMITS.projects),
  };
}

/** What waits for the model, prepared before any claim. `input` null: this cannot be judged, so the card decides. */
export interface PreparedStartCheck {
  messageId: string;
  actionHash: string;
  input: StartCheckInput | null;
  /** ADR-0202: a `judgedAlways` kind, whose answer is kept per message and action (`earlierStartAnswer`). */
  kept?: true;
  /** ADR-0202: the second question and the number of the chosen chat in it, when other chats share a word with it. */
  pick?: Pick;
}

/** The second question about a send (ADR-0202), and the number only the server knows. */
export interface Pick {
  input: PickCheckInput;
  chosen: number;
}

/** The answer, bound to one message, one action and exactly what the model read. */
export interface StartChecked {
  messageId: string;
  actionHash: string;
  inputSha256: string;
  /** Empty: the words ask for exactly this. */
  reasons: readonly StartCheckReason[];
}

export const startInputDigest = (input: StartCheckInput): string => sha256Hex(canonicalJson(input));

/** ADR-0202: what binds an answer to both questions when the second one was asked; else exactly as before. */
export const checkDigest = (input: StartCheckInput, pick?: PickCheckInput): string =>
  pick ? sha256Hex(canonicalJson({ input, pick })) : startInputDigest(input);

/** An order of names derived from the action, so a retry reads the same list and nobody chooses the place. */
const byAction = (seed: string, names: readonly string[]) =>
  names
    .map((name) => ({ name, key: sha256Hex(`${seed}\n${name}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.name < b.name ? -1 : 1))
    .map((e) => e.name);

/**
 * ADR-0202: the second question about a send, built from what the first one reads. The person's words and what they
 * were shown, and a numbered list of the chosen chat among the others that share a word with it: those that hold its
 * name or are held by it first, then the rest, each in an order derived from the action, and the whole list in such an
 * order too. Nothing says which one was chosen or what would be sent. Undefined: no other chat shares a word, nothing to
 * ask. Null: more closely named chats than the list holds, so the card decides.
 */
export function pickOf(input: StartCheckInput, action: JudgedSend, seed: string): Pick | null | undefined {
  if (!action.strong.length && !action.weak.length) return undefined;
  const room = LIMITS.pickChats - 1;
  if (action.strong.length > room) return null;
  const others = [...byAction(seed, action.strong), ...byAction(seed, action.weak)].slice(0, room);
  const entries = [{ name: action.chat, chosen: true }, ...others.map((name) => ({ name, chosen: false }))]
    .map((e, i) => ({ ...e, key: sha256Hex(`${seed}\n${i}\n${e.name}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const parsed = PickCheckInput.safeParse({
    person: input.person,
    untrusted: {
      shown_to_person: input.untrusted.shown_to_person,
      chats: entries.map((e, i) => ({ n: i + 1, name: e.name })),
    },
  });
  if (!parsed.success) return null;
  return { input: parsed.data, chosen: entries.findIndex((e) => e.chosen) + 1 };
}

/** At most `max` UTF-16 units, never half a surrogate pair. */
function cut(text: string, max: number): { text: string; cut?: true } {
  if (text.length <= max) return { text };
  return { text: text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, ""), cut: true };
}

const CODE = /(`+)([\s\S]+?)\1(?!`)/g;
/** Tags, links and tilde blocks can hold text the page does not show. */
const HIDES = /<[!?/a-z]|\]\s*[([:]|~{3}|\$\$/i;

/** What a message surely showed, code included: a draft of the order is often a block. */
function read(body: string): string {
  if (readWidget(body) || HIDES.test(body.replace(CODE, " "))) return visibleText(body);
  return body.replace(/^\s*```[ \t]*mermaid\b[\s\S]*?^\s*```/gimu, "");
}

const recent = () =>
  gt(messages.createdAt, sql`now() - make_interval(hours => ${CHAT_CONSENT_MAX_AGE_HOURS})`);

/** The person's own messages an app session sent, newest first. */
function own(tx: Tx, p: { conversationId: string; userId: string }, limit: number, ...within: SQL[]) {
  return tx
    .select({ seq: messages.seq, body: messages.body, originKind: messages.originKind })
    .from(messages)
    .leftJoin(transferOrigins, eq(transferOrigins.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, p.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, p.userId),
        inArray(messages.clientKind, [...APP_CLIENTS]),
        isNull(messages.turnEventId),
        isNull(messages.systemEvent),
        isNull(messages.deletedAt),
        isNull(messages.editedAt),
        isNull(transferOrigins.id),
        ...within,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(limit);
}

/** Whether a card of this same action was on screen when they wrote, posted since they last wrote. */
async function cardShown(tx: Tx, p: ConsentProof, actionHash: string, previous: number): Promise<boolean> {
  const [card] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(messages, eq(messages.id, approvalRequests.cardMessageId))
    .where(
      and(
        eq(approvalRequests.actionHash, actionHash),
        eq(approvalRequests.requestedForUserId, p.turn.userId),
        eq(messages.conversationId, p.turn.conversationId),
        isNull(messages.deletedAt),
        gt(messages.seq, previous),
        lt(messages.seq, p.seq),
      ),
    )
    .limit(1);
  return !!card;
}

/** Everything the model reads about this action, or null when it cannot be judged. */
export async function startCheckInput(
  tx: Tx,
  p: ConsentProof,
  actionHash: string,
  action: JudgedAction,
): Promise<StartCheckInput | null> {
  // Only the words this turn received: whoever relies on older ones left newer ones out.
  if (!p.current) return null;
  const proposed = proposedOf(action);
  if (!proposed) return null;
  const rows = (await own(tx, p.turn, LIMITS.messages, recent(), lte(messages.seq, p.seq))).reverse();
  const person = rows.map((m) => ({ ...m, body: ownWords(m.body) })).filter((m) => m.body);
  if (person.at(-1)?.seq !== p.seq) return null;
  // ADR-0202: a send is judged only on the whole of the message that asks for it; a cut one is the card's to decide.
  if (action.kind === "whatsapp" && (person.at(-1)?.body.length ?? 0) > LIMITS.messageChars) return null;
  const shown = (await agentSaid(tx, p, person.at(-3)?.seq ?? 0, "newest"))
    .filter((m) => !m.colleague)
    .map((m) => ({ seq: m.seq, text: read(m.body).trim() }))
    .filter((m) => m.text)
    .slice(-LIMITS.shown);
  const carded = await cardShown(tx, p, actionHash, person.at(-2)?.seq ?? 0);
  const parsed = StartCheckInput.safeParse({
    person: person.map((m) => ({
      how: m.originKind === null ? "wrote" : "picked",
      ...cut(m.body, LIMITS.messageChars),
    })),
    card: !carded ? "none" : action.shownWhole ? "whole" : "cut",
    untrusted: {
      shown_to_person: shown.map((m) => ({
        after: person.filter((o) => o.seq < m.seq).length,
        ...cut(m.text, LIMITS.shownChars),
      })),
      ...proposed,
    },
  });
  return parsed.success ? parsed.data : null;
}

const spaced = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Whether the person typed this whole order in one message. Only where the text came from depends on it (the mark the
 * session keeps), never whether it may start.
 */
export async function orderIsTheirs(
  tx: Tx,
  p: { conversationId: string; userId: string },
  order: string,
): Promise<boolean> {
  const wanted = spaced(order);
  return (await own(tx, p, LIMITS.messages, recent())).some(
    (m) => m.originKind === null && spaced(ownWords(m.body)).includes(wanted),
  );
}

/** What the person wrote before a proposal, for its review: their last messages in their private chat. */
export async function writtenBefore(tx: Tx, proposalId: string): Promise<string[]> {
  const [p] = await tx
    .select({
      conversationId: workZoneProposals.conversationId,
      userId: workZoneProposals.requestedForUserId,
      createdAt: workZoneProposals.createdAt,
      kind: conversations.kind,
    })
    .from(workZoneProposals)
    .innerJoin(conversations, eq(conversations.id, workZoneProposals.conversationId))
    .where(eq(workZoneProposals.id, proposalId))
    .limit(1);
  if (!p || !isPrivateBotChat(p.kind)) return [];
  const rows = await own(tx, p, 3, lte(messages.createdAt, p.createdAt));
  return rows
    .reverse()
    .map((m) => cut(m.body.trim(), LIMITS.messageChars).text)
    .filter(Boolean);
}

/** The audits of a kept check: the one for a send (ADR-0202). Work Zone checks are never read back (ADR-0181). */
const KEPT_CHECKS = ["whatsapp.send_checked"];
const REPEATED: readonly StartCheckReason[] = ["repeated"];
type Kept = { actionHash: string; verdict: unknown; reasons: unknown };

/**
 * ADR-0202: what an earlier ask settled for this message and action, from the audit each ask writes (in the person's
 * organization, never before the message). Its no or doubt as it was; `repeated` for an earlier clear answer, or once the
 * message was asked about as many actions as it may be, or got no usable answer as often as it may. An ask that got no
 * usable answer (`unchecked`) never settles anything by itself. Null: ask the judge.
 */
export async function earlierStartAnswer(
  tx: Tx,
  messageId: string,
  actionHash: string,
): Promise<readonly StartCheckReason[] | null> {
  const [message] = await tx
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.id, messageId));
  if (!message) return REPEATED;
  const checks = (await tx
    .select({
      actionHash: sql<string>`${auditEvents.metadata}->>'actionHash'`,
      verdict: sql<unknown>`${auditEvents.metadata}->'verdict'`,
      reasons: sql<unknown>`${auditEvents.metadata}->'reasons'`,
    })
    .from(auditEvents)
    .where(
      and(
        gte(auditEvents.occurredAt, message.createdAt),
        inArray(auditEvents.action, KEPT_CHECKS),
        sql`${auditEvents.metadata}->>'messageId' = ${messageId}`,
      ),
    )
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))) as Kept[];
  const answered = checks.filter((c) => c.verdict === "clear" || c.verdict === "unclear");
  const first = answered.find((c) => c.actionHash === actionHash);
  if (first) {
    const no = Array.isArray(first.reasons) ? (first.reasons as StartCheckReason[]) : [];
    return first.verdict === "unclear" && no.length > 0 ? no : REPEATED;
  }
  if (new Set(answered.map((c) => c.actionHash)).size >= LIMITS.perMessage) return REPEATED;
  const unanswered = checks.filter((c) => c.verdict === "unchecked").length;
  return unanswered >= LIMITS.uncheckedPerMessage ? REPEATED : null;
}
