import {
  PULSE_REPORT_LIMITS as LIMITS,
  type PulseFactItem,
  PulseFacts,
  type PulseFate,
  type PulseSource,
  withoutChatSecrets,
} from "@ocw/contracts";
import {
  automations,
  coordinationCases as cases,
  conversationMembers,
  followUps as F,
  pulseMatters as M,
  messages,
  followUpRevisions as R,
  pulseTold as T,
  type Tx,
  pulseWakes as W,
  withSavepoint,
} from "@ocw/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import type { Core } from "../../core";
import { cutChars } from "../artifact";
import { externalKeyHash, itemKeySecret } from "../automation";
import { agentChatOf, createConversationAccess } from "../chat";
import { unreadMentions, workZoneSessions } from "../digest";
import { ownRecentWords } from "../memory-growth";
import { snippetOf } from "../notification";
import { memberDirectory } from "../organization";
import type { BackgroundDeps } from "./access";
import type { BackgroundActor } from "./occurrences";
import { nextActor } from "./work-status";

/**
 * ADR-0198: what a wake is told. Tandem's own data, each source through the module that owns it, as the person and as of
 * now. Names, states and dates: other people's prose stays where it is, but for how a request begins, which marks the
 * wake. A source that fails is named, never "nothing".
 */

const DAY_MS = 24 * 60 * 60_000;
/** Mentions and sessions older than this are not news for anybody. */
const FRESH_MS = 3 * DAY_MS;
const SAID_MS = 7 * DAY_MS;
const PER_SOURCE = 20;
const ITEMS = 60;

/** Something of Tandem as it is now, and where it opens. */
export interface PulseThing extends Omit<PulseFactItem, "new"> {
  href: string | null;
}

type Reader = (
  tx: Tx,
  p: { userId: string; agentId: string; chatId: string | null; now: Date },
) => Promise<PulseThing[]>;

const iso = (at: string | Date) => new Date(at).toISOString();
const line = (text: string) => cutChars(text.replace(/\s+/gu, " ").trim(), 400).text;
/** How something that somebody else wrote begins. */
const begins = (body: string): { words?: string } => {
  const words = cutChars(snippetOf(withoutChatSecrets(body)), LIMITS.wordsMax).text.trim();
  return words ? { words } : {};
};
const thing = (
  source: PulseSource,
  id: string,
  t: { text: string; words?: string; state: string; at: string | Date; href: string | null },
): PulseThing => ({
  key: `${source}:${id}`,
  source,
  ...t,
  text: line(withoutChatSecrets(t.text)),
  at: iso(t.at),
});

function readers(deps: BackgroundDeps): Record<PulseSource, Reader> {
  const access = createConversationAccess(deps.core);
  return {
    async approvals(tx, { userId }) {
      if (!deps.inbox) throw new Error("No approvals inbox");
      const { items } = await deps.inbox.list(tx, userId);
      const asked = items.flatMap((i) =>
        i.type === "question" && i.pointer?.cardMessageId ? [i.pointer.cardMessageId] : [],
      );
      const askedAt = new Map(
        asked.length
          ? (
              await tx
                .select({ id: messages.id, at: messages.createdAt })
                .from(messages)
                .where(inArray(messages.id, asked))
            ).map((m) => [m.id, m.at])
          : [],
      );
      return items.map((i) => {
        if (i.type === "connection_request")
          return thing("approvals", i.request.id, {
            text: "Someone in the company waits for you to turn on a service connection",
            state: "pending",
            at: i.request.openedAt,
            href: i.pointer?.route ?? null,
          });
        if (i.type === "question")
          return thing("approvals", i.question.id, {
            text: `${i.agent.name} asked you a question and waits for your answer`,
            state: "pending",
            at: askedAt.get(i.pointer?.cardMessageId ?? "") ?? i.question.expiresAt,
            href: i.pointer?.route ?? null,
          });
        const { approval } = i;
        // A title may be words of whoever asked, or of what they read: only one of the person's own work is shown.
        const own =
          approval.requestedBy.userId === userId &&
          !approval.headline?.chips?.some((chip) => chip.kind === "tainted");
        return thing("approvals", approval.id, {
          text:
            own && approval.headline
              ? `Waits for your decision: ${approval.headline.title}`
              : `A request of ${approval.requestedBy.displayName || "someone"} waits for your decision`,
          state: "pending",
          at: approval.createdAt,
          href: i.pointer?.route ?? `/approvals/${approval.id}`,
        });
      });
    },

    async messages(tx, { userId, agentId, chatId, now }) {
      const lines = await unreadMentions(tx, { access }, userId, new Date(now.getTime() - FRESH_MS));
      return lines.flatMap(({ ref, title, at, href }) =>
        // What the agent itself wrote is not news to it.
        !ref || ref.actorId === agentId || ref.conversationId === chatId
          ? []
          : [thing("messages", ref.id, { text: title, state: ref.state, at, href })],
      );
    },

    async work_zone(tx, { userId, now }) {
      const lines = await workZoneSessions(tx, deps.perms, userId, new Date(now.getTime() - FRESH_MS));
      return lines.flatMap(({ ref, detail, at, href }) =>
        ref
          ? [
              thing("work_zone", ref.id, {
                // Never its title, which may be words of a colleague or of what the session read.
                text: `${ref.asked ?? "A Work Zone session"}: ${detail ?? ref.state}`,
                state: ref.state,
                at,
                href,
              }),
            ]
          : [],
      );
    },

    async follow_ups(tx, { userId, agentId }) {
      const rows = await tx
        .select({ row: F, terms: R.terms })
        .from(F)
        .innerJoin(R, and(eq(R.followUpId, F.id), eq(R.revision, F.revision)))
        .where(and(eq(F.userId, userId), eq(F.agentId, agentId), eq(F.status, "ready")))
        .orderBy(desc(F.lastCheckedAt), desc(F.id))
        .limit(PER_SOURCE);
      return rows.map(({ row, terms }) =>
        thing("follow_ups", row.id, {
          // Which of the two: "ready" by itself reads as if what they wait for had happened.
          text:
            row.sourceKind === "date"
              ? `The day chosen to look at this follow-up came: ${terms.objective}`
              : `Everything this follow-up checks for has happened: ${terms.objective}`,
          state: `ready ${row.revision}`,
          at: row.lastCheckedAt ?? row.createdAt,
          href: null,
        }),
      );
    },

    async requests(tx, { userId }) {
      const rows = (
        await tx
          .select()
          .from(cases)
          .where(ne(cases.kind, "notice"))
          .orderBy(desc(cases.updatedAt), desc(cases.id))
          .limit(200)
      ).filter((row) => nextActor(row) === userId);
      if (!rows.length) return [];
      const people = await memberDirectory(tx);
      return rows.slice(0, PER_SOURCE).map((row) => {
        const other = row.senderId === userId ? row.recipientId : row.senderId;
        const due = row.dueAt ? `, due ${iso(row.dueAt).slice(0, 10)}` : "";
        return thing("requests", row.id, {
          text: `${people.get(other)?.displayName ?? "A colleague"} waits for you about a request${due}`,
          // No tool of a wake reads it, and without it nobody can tell what they wait for.
          ...begins(row.subject),
          state: `${row.state} ${row.version}`,
          at: row.updatedAt,
          href: null,
        });
      });
    },

    async automations(tx, { userId }) {
      const rows = await tx
        .select({
          id: automations.id,
          name: automations.name,
          at: automations.updatedAt,
          ran: automations.lastRunAt,
        })
        .from(automations)
        .where(and(eq(automations.runAsUserId, userId), eq(automations.status, "needs_attention")))
        .orderBy(desc(automations.updatedAt), desc(automations.id))
        .limit(PER_SOURCE);
      return rows.map((row) =>
        thing("automations", row.id, {
          text: `The automation “${row.name}” stopped and needs attention`,
          // The run that stopped it: stopping again after a fix is something new.
          state: `needs_attention ${row.ran ? iso(row.ran) : ""}`.trim(),
          at: row.at,
          href: `/bots/automations?edit=${row.id}`,
        }),
      );
    },
  };
}

/** Everything of Tandem that waits for the person or changed lately, newest first, and what could not be read. */
export async function readPulseThings(
  tx: Tx,
  deps: BackgroundDeps,
  p: { userId: string; agentId: string; chatId: string | null },
  now: Date,
): Promise<{ things: PulseThing[]; unread: PulseSource[] }> {
  const things: PulseThing[] = [];
  const unread: PulseSource[] = [];
  for (const [source, read] of Object.entries(readers(deps)) as [PulseSource, Reader][]) {
    try {
      things.push(
        ...(await withSavepoint(
          tx,
          (sp) => read(sp, { ...p, now }),
          () => true,
        )),
      );
    } catch (err) {
      deps.core.log.warn({ source, err: { name: (err as Error)?.name } }, "Pulse could not read a source");
      unread.push(source);
    }
  }
  things.sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
  return { things: things.slice(0, ITEMS), unread };
}

/** The same things with how each message begins, only for the two small questions. The ids come from `readPulseThings`, so
 * the person may read them. */
export async function withFirstWords<T extends Pick<PulseThing, "key" | "source" | "words">>(
  tx: Tx,
  things: readonly T[],
): Promise<T[]> {
  const ids = things.filter((t) => t.source === "messages").map((t) => t.key.slice("messages:".length));
  if (!ids.length) return [...things];
  const rows = await tx
    .select({ id: messages.id, body: messages.body })
    .from(messages)
    .where(and(inArray(messages.id, ids), isNull(messages.deletedAt)));
  const words = new Map(rows.map((r) => [`messages:${r.id}`, begins(r.body)]));
  return things.map((t) => ({ ...t, ...words.get(t.key) }));
}

/** Which keys were told, and in which state. Both are keyed hashes: the ledger says nothing to who reads it. */
export function pulseLedger(core: Core, p: { organizationId: string; pulseId: string }) {
  const secret = itemKeySecret(core.env.OCW_ENCRYPTION_KEY);
  const hash = (key: string) =>
    externalKeyHash(secret, { organizationId: p.organizationId, automationId: p.pulseId, key });
  const hashes = (a: { key: string; state?: string | undefined }) => ({
    keyHash: hash(a.key),
    stateHash: a.state ? hash(`state\u0000${a.key}\u0000${a.state.toLowerCase()}`) : null,
  });
  return {
    hashes,
    /** Told already, and when: this very thing, as it is now. */
    async told(
      tx: Tx,
      about: readonly { key: string; state?: string | undefined }[],
    ): Promise<Map<string, string>> {
      if (!about.length) return new Map();
      const wanted = about.map((a) => ({ key: a.key, ...hashes(a) }));
      const rows = new Map(
        (
          await tx
            .select({ keyHash: T.keyHash, stateHash: T.stateHash, toldAt: T.toldAt })
            .from(T)
            .where(
              and(
                eq(T.pulseId, p.pulseId),
                inArray(
                  T.keyHash,
                  wanted.map((w) => w.keyHash),
                ),
              ),
            )
        ).map((r) => [r.keyHash, r]),
      );
      return new Map(
        wanted.flatMap((w): [string, string][] => {
          const row = rows.get(w.keyHash);
          return row && (w.stateHash === null || row.stateHash === w.stateHash)
            ? [[w.key, iso(row.toldAt)]]
            : [];
        }),
      );
    },
  };
}

const FATES: Readonly<Record<string, PulseFate>> = {
  held: "held",
  told_before: "told_before",
  closed: "closed",
  limit: "limit",
  outside_hours: "outside_hours",
};

/**
 * The last messages of this Pulse and what came of each, newest first. `sent`: only the ones the person got. What the
 * platform held back is for the agent's next wake alone, which is told what that means: whoever else reads it takes it
 * for said.
 */
export async function pulseHistory(tx: Tx, p: { pulseId: string; userId: string }, which: "sent" | "all") {
  const wakes = await tx
    .select()
    .from(W)
    .where(
      and(
        eq(W.pulseId, p.pulseId),
        eq(W.state, "done"),
        isNotNull(W.pending),
        which === "sent" ? eq(W.reason, "sent") : undefined,
      ),
    )
    .orderBy(desc(W.finishedAt), desc(W.id))
    .limit(10);
  const ids = wakes.flatMap((w) => (w.messageId ? [w.messageId] : []));
  const posted = new Map(
    ids.length
      ? (
          await tx
            .select({
              id: messages.id,
              conversationId: messages.conversationId,
              seq: messages.seq,
              read: conversationMembers.lastReadSeq,
            })
            .from(messages)
            .innerJoin(
              conversationMembers,
              and(
                eq(conversationMembers.conversationId, messages.conversationId),
                eq(conversationMembers.memberKind, "user"),
                eq(conversationMembers.memberId, p.userId),
              ),
            )
            .where(inArray(messages.id, ids))
        ).map((m) => [m.id, m])
      : [],
  );
  const list: PulseFacts["messages"] = [];
  let tainted = false;
  /** The next message of Pulse in the same chat: what came after it answers that one. */
  const before = new Map<string, number>();
  for (const w of wakes) {
    const { message = "", draft = null } = w.pending ?? {};
    const sent = w.messageId ? posted.get(w.messageId) : undefined;
    let answer: string | null = null;
    if (sent) {
      const [first] = await tx
        .select({ body: messages.body, seq: messages.seq })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, sent.conversationId),
            eq(messages.authorKind, "user"),
            eq(messages.authorId, p.userId),
            isNull(messages.deletedAt),
            gt(messages.seq, sent.seq),
          ),
        )
        .orderBy(asc(messages.seq))
        .limit(1);
      const until = before.get(sent.conversationId);
      if (first && (until === undefined || first.seq < until)) {
        answer = cutChars(withoutChatSecrets(first.body), 1_000).text;
        tainted ||= (await agentChatOf(tx, sent.conversationId))?.tainted === true;
      }
      before.set(sent.conversationId, sent.seq);
    }
    const fate: PulseFate = !sent
      ? w.reason === "sent"
        ? "read"
        : (FATES[w.reason ?? ""] ?? "held")
      : answer !== null
        ? "answered"
        : sent.read >= sent.seq
          ? "read"
          : "unseen";
    tainted ||= w.tainted;
    list.push({
      at: iso(w.finishedAt ?? w.createdAt),
      text: cutChars([message, draft].filter(Boolean).join("\n\n"), LIMITS.messageMax).text,
      fate,
      answer,
    });
  }
  return { messages: list, pending: wakes.map((w) => w.pending), tainted };
}

/** What the agent has on its mind, the soonest first. */
export async function openMatters(tx: Tx, pulseId: string) {
  const rows = await tx
    .select()
    .from(M)
    .where(and(eq(M.pulseId, pulseId), eq(M.state, "open")))
    .orderBy(asc(M.lookAt), asc(M.id))
    .limit(LIMITS.openMatters);
  return rows.map(({ id, what, why, lookAt, tainted }) => ({
    id,
    what,
    why,
    lookAgainAt: lookAt ? iso(lookAt) : null,
    tainted,
  }));
}

/**
 * "Tomorrow I'll tell you": they answered after it was told, and this wake is the one the agent asked for since. Both are
 * needed, and telling it again takes another answer: what nobody answered is never said twice.
 */
export async function promisedAgain(
  tx: Tx,
  p: { userId: string; conversationId: string | null },
  dueAt: string | null,
  toldAt: string,
): Promise<boolean> {
  if (!p.conversationId || !dueAt || new Date(dueAt) <= new Date(toldAt)) return false;
  const [answer] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, p.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, p.userId),
        isNull(messages.deletedAt),
        gt(messages.createdAt, toldAt),
      ),
    )
    .limit(1);
  return !!answer;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Their own last words to this agent, newest first. */
export async function saidLately(
  tx: Tx,
  p: { userId: string; agentId: string },
  now: Date,
  limit: number,
): Promise<PulseFacts["said"]> {
  const said = await ownRecentWords(tx, {
    userId: p.userId,
    agentId: p.agentId,
    since: new Date(now.getTime() - SAID_MS),
    limit,
    maxChars: 1_000,
  });
  return said.map(({ at, text }) => ({ at, text: withoutChatSecrets(text) }));
}

/** What one wake is told, at most `factsBytes`. `tainted`: some of it was written after reading other people's words. */
export async function pulseFacts(
  tx: Tx,
  deps: BackgroundDeps,
  p: BackgroundActor & { pulseId: string; chatId: string | null },
  now: Date,
): Promise<{ facts: PulseFacts; tainted: boolean }> {
  const { things, unread } = await readPulseThings(tx, deps, p, now);
  const told = await pulseLedger(deps.core, p).told(tx, things);
  const matters = await openMatters(tx, p.pulseId);
  const closed = await tx
    .select({ what: M.what, tainted: M.tainted })
    .from(M)
    .where(and(eq(M.pulseId, p.pulseId), eq(M.state, "dropped")))
    .orderBy(desc(M.closedAt), desc(M.id))
    .limit(20);
  const history = await pulseHistory(tx, p, "all");
  const facts: PulseFacts = {
    items: things.map(({ href: _, ...item }) => ({ ...item, new: !told.has(item.key) })),
    said: await saidLately(tx, p, now, 30),
    matters: matters.map(({ tainted: _, ...m }) => m),
    closed: closed.map((m) => m.what),
    messages: history.messages,
    unread,
  };
  // Their oldest words go first, then why the last matters are open, then the oldest things and messages. What is open is
  // the last to go: fifty matters with their reasons are more than the whole size.
  const over = () => bytes(facts) > LIMITS.factsBytes;
  while (over() && facts.said.length) facts.said.pop();
  for (const matter of [...facts.matters].reverse()) {
    if (!over()) break;
    matter.why = null;
  }
  for (const list of [facts.items, facts.messages, facts.closed, facts.matters])
    while (over() && list.length) list.pop();
  return {
    facts: PulseFacts.parse(facts),
    tainted:
      history.tainted ||
      facts.items.some((i) => i.words !== undefined) ||
      [...matters, ...closed].some((m) => m.tainted),
  };
}
