import { randomUUID } from "node:crypto";
import {
  AgentChannelEventTypes,
  type AgentChannelTurnDone,
  cellTopic,
  hasChatSecret,
  PULSE_REPORT_LIMITS as LIMITS,
  type PulseCause,
  type PulseFactItem,
  type PulsePending,
  PulsePlan,
  type PulseReport,
  type PulseReportRefusal,
  PulseSource,
} from "@ocw/contracts";
import {
  agentTurns,
  pulseMatters as M,
  pulsePeople as P,
  pulseTold as T,
  type Tx,
  pulseWakes as W,
} from "@ocw/db";
import { and, count, eq, gt, inArray, isNotNull, lt, lte, ne, notInArray } from "drizzle-orm";
import type { AgentMention, PlatformCardInput } from "../../lib/chat-agent-bridge";
import type { PulseWakePort } from "../../lib/pulse";
import { hasConfirmedProfile } from "../agent";
import { buildMentionEvents } from "../agent-channel";
import { localWallTime } from "../automation";
import { agentChatOf, createAgentChat, markChatTainted } from "../chat";
import { type BackgroundDeps, personalOwner } from "./access";
import { backgroundNow } from "./clock";
import { companyPulseOn } from "./human-pulse";
import type { BackgroundActor } from "./occurrences";
import { pulseCard, spanish } from "./pulse-card";
import { decide } from "./pulse-decide";
import { type PulseThing, promisedAgain, pulseFacts, pulseLedger, readPulseThings } from "./pulse-facts";
import { type PulseLink, pulseMessage } from "./pulse-message";
import { inWindow, localDay, nextOpening, nextPlanned } from "./pulse-plan";

/**
 * ADR-0198: one wake, from the turn that thinks to the message the person reads or the reason there is none. Every step
 * runs as the person, under the lock of their row and then of the wake's, and reads again what may have changed.
 */

export type PulsePerson = typeof P.$inferSelect;
export type PulseWake = typeof W.$inferSelect;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A wake nobody finished in this time is lost: the next look closes it. */
const WAKE_LEASE_MS = 30 * MINUTE_MS;
/** A matter is thought about again no sooner than this. */
const MATTER_SOONEST_MS = 30 * MINUTE_MS;
const MATTER_DAYS = 30;
const MATTER_LATEST_MS = 365 * DAY_MS;
const TOLD_DAYS = 180;
const PENDING_DAYS = 30;
/** Wakes that fail in a row before Pulse rests until the person's next day. */
export const PULSE_FAILURES = 3;
/** What the turn is told; everything it needs travels as data in its own block. */
const WAKE_SENTENCE = "Think about this person's day with the pulse block, then end with your report.";

const TANDEM = new Set<string>(PulseSource.options);
const sourceOf = (key: string) => {
  const source = key.slice(0, key.indexOf(":"));
  return TANDEM.has(source) ? (source as PulseSource) : null;
};

/** The person's own clock, with the day of the week. */
export function localClock(plan: Pick<PulsePlan, "timeZone">, at: Date): string {
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: plan.timeZone }).format(at);
  return `${day} ${localWallTime(at, plan.timeZone).slice(0, 16).replace("T", " ")}`;
}

export async function lockPulse(
  tx: Tx,
  p: { userId: string; pulseId?: string },
): Promise<PulsePerson | null> {
  const [row] = await tx
    .select()
    .from(P)
    .where(and(eq(P.userId, p.userId), ...(p.pulseId ? [eq(P.id, p.pulseId)] : [])))
    .for("update");
  return row ?? null;
}

/** Why this Pulse may not work now, or null. The company, the person and access are read again each time. */
export async function pulseBar(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  agentId: string,
): Promise<"switched_off" | "suspended" | null> {
  if (person.state === "off" || !(await companyPulseOn(tx))) return "switched_off";
  if (person.agentId !== agentId) return "suspended";
  return (await personalOwner(tx, deps, agentId))?.bot.status === "ready" ? null : "suspended";
}

/** Whether Pulse may write to the person now: their hours, their days, no day off and no pause. */
export async function atWork(tx: Tx, deps: BackgroundDeps, person: PulsePerson, now: Date) {
  const plan = PulsePlan.parse(person.plan);
  const day = localDay(plan, now);
  if (!inWindow(plan, now) || (person.pausedUntil && day < person.pausedUntil)) return false;
  return !(await deps.away?.(tx, person.userId, day));
}

const sentOn = async (tx: Tx, pulseId: string, day: string) => {
  const [row] = await tx
    .select({ n: count() })
    .from(W)
    .where(and(eq(W.pulseId, pulseId), eq(W.day, day), isNotNull(W.messageId)));
  return row?.n ?? 0;
};

const audit = (
  tx: Tx,
  deps: BackgroundDeps,
  w: PulseWake,
  action: "background.pulse_woke" | "background.pulse_wake_ended",
  metadata: Record<string, unknown>,
) =>
  deps.core.audit.record(tx, {
    action,
    actorKind: "system",
    userId: w.userId,
    agentId: w.agentId,
    resourceType: "pulse_wake",
    resourceId: w.id,
    metadata: { eventId: w.eventId, ...metadata },
  });

type End = Partial<Pick<PulseWake, "verdict" | "messageId" | "pending" | "tainted">>;

/** Closes a wake once. A code says why, never words of the turn. */
export async function endWake(
  tx: Tx,
  deps: BackgroundDeps,
  w: PulseWake,
  state: "done" | "failed" | "cancelled",
  reason: string,
  now: Date,
  also: End = {},
) {
  await tx
    .update(W)
    .set({ ...also, state, reason, finishedAt: now.toISOString() })
    .where(eq(W.id, w.id));
  await audit(tx, deps, w, "background.pulse_wake_ended", { state, reason });
}

/** Three failures in a row rest until the next day and are told once, in plain words. */
export async function failWake(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  w: PulseWake,
  reason: string,
  now: Date,
) {
  await endWake(tx, deps, w, "failed", reason, now);
  const plan = PulsePlan.parse(person.plan);
  const failures = person.failures + 1;
  await tx
    .update(P)
    .set({
      failures,
      ...(failures >= PULSE_FAILURES ? { wakeAt: nextOpening(plan, now).toISOString() } : {}),
    })
    .where(eq(P.id, person.id));
  if (failures !== PULSE_FAILURES || !person.conversationId) return;
  if (!(await atWork(tx, deps, person, now)) || (await pulseBar(tx, deps, person, w.agentId))) return;
  const es = await spanish(tx, person, w.agentId, now);
  await deps.core.chatAgent.postAgentMessageIn(tx, {
    agentId: w.agentId,
    conversationId: person.conversationId,
    threadRootId: null,
    body: es
      ? "Hoy no he podido revisar tus cosas: lo he intentado tres veces y ha fallado. Lo vuelvo a intentar tu próximo día de trabajo."
      : "I could not look at your things today: I tried three times and it failed. I will try again on your next working day.",
    idempotencyKey: `pulse-failed:${w.id}`,
    onBehalfOfUserId: person.userId,
    researchReport: true,
    origin: { kind: "chat_open", refId: null, turnEventId: null },
  });
}

/** The one chat of this Pulse and its standing card, which every wake hangs from: a silent one leaves no trace. */
async function pulseChat(tx: Tx, deps: BackgroundDeps, person: PulsePerson, agentId: string, now: Date) {
  const { core } = deps;
  if (person.conversationId && person.cardMessageId) {
    const chat = await agentChatOf(tx, person.conversationId);
    if (chat?.agentId === agentId && chat.ownerUserId === person.userId)
      return { conversationId: person.conversationId, cardMessageId: person.cardMessageId };
  }
  const { conversationId } = await createAgentChat(
    tx,
    { audit: core.audit, realtime: core.realtime },
    {
      agentId,
      ownerUserId: person.userId,
      title: "Pulse",
      titleSource: "agent",
      emoji: "bell",
      originKind: "chat_open",
      originRef: person.id,
      openKey: "pulse",
    },
  );
  const { summary, fields } = await pulseCard(tx, person, agentId, now);
  const card = await core.chatAgent.postAgentMessageIn(tx, {
    agentId,
    conversationId,
    threadRootId: null,
    body: summary,
    idempotencyKey: `pulse-card:${person.id}:${conversationId}`,
    onBehalfOfUserId: person.userId,
    researchReport: true,
    silent: true,
    origin: { kind: "chat_open", refId: null, turnEventId: null },
    cardPlatformOwned: true,
    card: {
      kind: "generic",
      title: "Pulse",
      summary,
      status: "info",
      fields,
      actions: [],
    } satisfies PlatformCardInput,
  });
  await tx.update(P).set({ conversationId, cardMessageId: card.messageId }).where(eq(P.id, person.id));
  return { conversationId, cardMessageId: card.messageId };
}

/** What nobody needs any more: old hashes, old unsent words and matters past their time. */
async function forget(tx: Tx, pulseId: string, now: Date) {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  await tx.delete(T).where(and(eq(T.pulseId, pulseId), lt(T.toldAt, before(TOLD_DAYS))));
  await tx
    .update(W)
    .set({ pending: null })
    .where(
      and(
        eq(W.pulseId, pulseId),
        isNotNull(W.pending),
        inArray(W.state, ["done", "failed", "cancelled"]),
        lt(W.finishedAt, before(PENDING_DAYS)),
      ),
    );
  await tx
    .update(M)
    .set({ state: "done", closedAt: now.toISOString(), updatedAt: now.toISOString() })
    .where(and(eq(M.pulseId, pulseId), eq(M.state, "open"), lt(M.expiresAt, now.toISOString())));
  await tx.delete(M).where(and(eq(M.pulseId, pulseId), lt(M.closedAt, before(MATTER_DAYS))));
}

/** Wakes the agent: its facts, one ledger row and one turn, all or nothing. */
export async function startWake(
  tx: Tx,
  deps: BackgroundDeps,
  actor: BackgroundActor,
  person: PulsePerson,
  cause: PulseCause,
  now: Date,
): Promise<void> {
  const { core } = deps;
  const { organizationId, userId, agentId } = actor;
  const plan = PulsePlan.parse(person.plan);
  const day = localDay(plan, now);
  const chat = await pulseChat(tx, deps, person, agentId, now);
  await forget(tx, person.id, now);
  const { facts, tainted } = await pulseFacts(
    tx,
    deps,
    { ...actor, pulseId: person.id, chatId: chat.conversationId },
    now,
  );
  const [wake] = await tx
    .insert(W)
    .values({
      organizationId,
      userId,
      agentId,
      pulseId: person.id,
      cause,
      eventId: randomUUID(),
      createdAt: now.toISOString(),
      tainted,
      day,
      dueAt:
        facts.matters
          .flatMap((m) => (m.lookAgainAt && new Date(m.lookAgainAt) <= now ? [m.lookAgainAt] : []))
          .sort()
          .at(-1) ?? null,
      leaseUntil: new Date(now.getTime() + WAKE_LEASE_MS).toISOString(),
    })
    .returning();
  if (!wake) throw new Error("a wake was not stored");
  await tx
    .update(M)
    .set({ lookAt: null })
    .where(and(eq(M.pulseId, person.id), eq(M.state, "open"), lte(M.lookAt, now.toISOString())));
  await tx
    .update(P)
    .set({ wakeAt: nextPlanned(plan, now).toISOString(), newsAt: now.toISOString() })
    .where(eq(P.id, person.id));
  const mention: AgentMention = {
    organizationId,
    conversationId: chat.conversationId,
    threadRootId: chat.cardMessageId,
    messageId: chat.cardMessageId,
    agentIds: [agentId],
    author: { kind: "user", id: userId, displayName: "" },
    body: WAKE_SENTENCE,
    createdAt: now.toISOString(),
    delivery: "dm",
    trigger: "pulse",
    origin: { kind: "pulse", ref: wake.id },
    taintedAtStart: tainted,
    eventId: wake.eventId,
    pulse: {
      wakeId: wake.id,
      cause,
      localTime: localClock(plan, now),
      timeZone: plan.timeZone,
      messagesLeft: Math.max(0, plan.messagesPerDay - (await sentOn(tx, person.id, day))),
      facts,
    },
  };
  const [event] = await buildMentionEvents(tx, mention, {
    core,
    perms: deps.perms,
    memory: deps.memory,
    modelLabel: deps.modelLabel,
  });
  if (!event) {
    await failWake(tx, deps, { ...person, ...chat }, wake, "unavailable", now);
    return;
  }
  await core.realtime.appendEvent(tx, cellTopic(organizationId), AgentChannelEventTypes.mention, event, {
    actorUserId: userId,
  });
  await audit(tx, deps, wake, "background.pulse_woke", { cause });
}

/** A time the agent asked for, moved into the person's hours. */
function matterTime(plan: PulsePlan, at: string, now: Date): Date {
  const t = Math.min(
    Math.max(Date.parse(at), now.getTime() + MATTER_SOONEST_MS),
    now.getTime() + MATTER_LATEST_MS,
  );
  const asked = new Date(t);
  return inWindow(plan, asked) ? asked : nextOpening(plan, asked);
}

/** Returns the ones it closed. */
async function keepMatters(
  tx: Tx,
  person: PulsePerson,
  w: PulseWake,
  changes: PulseReport["matters"],
  now: Date,
): Promise<string[]> {
  const closed: string[] = [];
  if (!changes.length) return closed;
  const plan = PulsePlan.parse(person.plan);
  const open = new Map(
    (
      await tx
        .select()
        .from(M)
        .where(and(eq(M.pulseId, person.id), eq(M.state, "open")))
        .for("update")
    ).map((m) => [m.id, m]),
  );
  let room = LIMITS.openMatters - open.size;
  const at = now.toISOString();
  for (const c of changes) {
    const lookAt = c.lookAgainAt ? matterTime(plan, c.lookAgainAt, now) : null;
    const expiresAt = new Date(
      Math.max(now.getTime() + MATTER_DAYS * DAY_MS, (lookAt?.getTime() ?? 0) + 7 * DAY_MS),
    ).toISOString();
    if (c.id === undefined) {
      if (!c.what || room <= 0) continue;
      room -= 1;
      await tx.insert(M).values({
        organizationId: person.organizationId,
        userId: person.userId,
        pulseId: person.id,
        what: c.what,
        why: c.why ?? null,
        lookAt: lookAt?.toISOString() ?? null,
        tainted: w.tainted,
        expiresAt,
      });
      continue;
    }
    // An id that is not one of its open matters changes nothing.
    const current = open.get(c.id);
    if (!current) continue;
    if (c.done) room += 1;
    await tx
      .update(M)
      .set({
        ...(c.what ? { what: c.what } : {}),
        ...(c.why ? { why: c.why } : {}),
        ...(c.lookAgainAt === undefined ? {} : { lookAt: lookAt?.toISOString() ?? null }),
        ...(c.done ? { state: "done" as const, closedAt: at } : {}),
        tainted: current.tainted || w.tainted,
        expiresAt,
        updatedAt: at,
      })
      .where(eq(M.id, c.id));
    if (!c.done) continue;
    open.delete(c.id);
    closed.push(c.id);
  }
  return closed;
}

/** What a message would say now, or the code of why it is not sent. */
export type PulseCheck =
  | { refused: { state: "done" | "cancelled"; reason: string } }
  | { refused: null; about: PulseFactItem[]; links: PulseLink[]; states: PulsePending["about"] };

/** Everything the server proves before a message leaves. Run before the second look and again after it. */
export async function checkPending(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  w: PulseWake,
  now: Date,
): Promise<PulseCheck> {
  const no = (reason: string, state: "done" | "cancelled" = "done") => ({ refused: { state, reason } });
  const bar = await pulseBar(tx, deps, person, w.agentId);
  if (bar) return no(bar, "cancelled");
  const [turn] = await tx
    .select({ stoppedAt: agentTurns.stoppedAt })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, w.eventId));
  if (turn?.stoppedAt) return no("person", "cancelled");
  const plan = PulsePlan.parse(person.plan);
  if (!(await atWork(tx, deps, person, now))) return no("outside_hours");
  if ((await sentOn(tx, person.id, w.day)) >= plan.messagesPerDay) return no("limit");
  const about = w.pending?.about ?? [];
  // What they have just closed may be what this is about, and only words say so. Nothing counts as told, so the next wake
  // knows it and can still write.
  const [closed] = await tx
    .select({ id: M.id })
    .from(M)
    .where(
      and(eq(M.pulseId, person.id), gt(M.closedAt, w.createdAt), notInArray(M.id, w.pending?.closed ?? [])),
    )
    .limit(1);
  if (closed) return no("closed");

  let current = new Map<string, PulseThing>();
  let unread: PulseSource[] = [];
  if (about.some((a) => sourceOf(a.key))) {
    const read = await readPulseThings(
      tx,
      deps,
      { userId: person.userId, agentId: w.agentId, chatId: person.conversationId },
      now,
    );
    current = new Map(read.things.map((t) => [t.key, t]));
    unread = read.unread;
  }
  for (const { key } of about) {
    const source = sourceOf(key);
    if (source && !current.has(key) && !unread.includes(source)) return no("closed");
  }
  // For what lives in Tandem the state is the server's own answer, never the agent's.
  const states = about.map(({ key, state }) => ({ key, state: current.get(key)?.state ?? state }));
  const ledger = pulseLedger(deps.core, { organizationId: person.organizationId, pulseId: person.id });
  const told = await ledger.told(tx, states);
  // The introduction is said once whatever it shows, and a second agent of theirs introduces itself again.
  if (w.cause !== "introduction" && told.size === new Set(states.map((s) => s.key)).size) {
    const last = [...told.values()].sort().at(-1) ?? now.toISOString();
    if (!(await promisedAgain(tx, person, w.dueAt, last))) return no("told_before");
  }
  const things = about.flatMap(({ key }) => current.get(key) ?? []);
  return {
    refused: null,
    states,
    about: things.map(({ href: _, ...item }) => ({ ...item, new: true })),
    links: things.flatMap((t) => (t.href ? [{ title: t.text, href: t.href }] : [])),
  };
}

/** Posts a checked message, as the agent, in its chat, and remembers what was told. */
export async function sendPending(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  w: PulseWake,
  check: Extract<PulseCheck, { refused: null }>,
  verdict: "send" | "unchecked",
  now: Date,
): Promise<void> {
  const { core } = deps;
  if (!w.pending?.message || !person.conversationId) {
    await endWake(tx, deps, w, "done", "silent", now);
    return;
  }
  // Before the message exists: whoever reads the chat from now on starts marked.
  if (w.tainted) await markChatTainted(tx, person.conversationId);
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: w.agentId,
    conversationId: person.conversationId,
    threadRootId: null,
    body: pulseMessage(w.pending, check.links),
    idempotencyKey: `pulse:${w.id}`,
    onBehalfOfUserId: person.userId,
    researchReport: true,
    reachesOut: true,
    origin: { kind: "chat_open", refId: null, turnEventId: w.eventId },
  });
  const ledger = pulseLedger(core, { organizationId: person.organizationId, pulseId: person.id });
  for (const { keyHash, stateHash } of new Map(
    check.states.map((s) => [s.key, ledger.hashes(s)] as const),
  ).values())
    await tx
      .insert(T)
      .values({
        organizationId: person.organizationId,
        userId: person.userId,
        pulseId: person.id,
        keyHash,
        stateHash,
        toldAt: now.toISOString(),
      })
      .onConflictDoUpdate({
        target: [T.organizationId, T.userId, T.keyHash],
        set: { stateHash, toldAt: now.toISOString() },
      });
  await endWake(tx, deps, w, "done", "sent", now, { messageId: posted.messageId, verdict });
  await tx
    .update(P)
    .set({ failures: 0, ...(person.state === "waiting" ? { state: "on" as const } : {}) })
    .where(eq(P.id, person.id));
}

/** Everything of a report that is stored, shown or read by a model later. */
const wordsOf = (r: PulseReport): string =>
  [
    r.message ?? "",
    r.draft ?? "",
    ...r.gaps,
    ...r.about.flatMap((a) => [a.key, a.state ?? ""]),
    ...r.matters.flatMap((m) => [m.what ?? "", m.why ?? ""]),
  ].join("\n");

type Who = { organizationId: string; userId: string };

/** What the Agent Channel says about the turn of a wake. */
export function pulsePort(
  deps: BackgroundDeps,
  clock: (who: Who) => Date = (who) => backgroundNow(deps.core, who),
): PulseWakePort {
  const { core } = deps;
  const wakeOf = async (tx: Tx, eventId: string): Promise<PulseWake | null> => {
    const [w] = await tx.select().from(W).where(eq(W.eventId, eventId)).for("update");
    return w ?? null;
  };
  return {
    async report(tx, { turn, report }): Promise<PulseReportRefusal | null> {
      const now = clock(turn);
      const person = await lockPulse(tx, { userId: turn.userId });
      const wake = person && (await wakeOf(tx, turn.eventId));
      if (!wake || wake.agentId !== turn.agentId) return "not_in_turn";
      if (wake.state !== "running")
        return wake.state === "reported" || wake.state === "done" ? "already_reported" : "ended";
      // Before anything is stored. Cutting it out would leave a draft that is no longer what the person says yes to.
      if (hasChatSecret(wordsOf(report))) return "secret";
      const w = { ...wake, tainted: wake.tainted || turn.tainted };
      const closed = await keepMatters(tx, person, w, report.matters, now);
      if (report.message === null) {
        await endWake(tx, deps, w, "done", "silent", now, { tainted: w.tainted });
        await tx.update(P).set({ failures: 0 }).where(eq(P.id, person.id));
        if (report.unwanted && w.cause === "introduction") await leaveAlone(tx, deps, person, now);
        return null;
      }
      const { message, draft, gaps, about } = report;
      await tx
        .update(W)
        .set({
          state: "reported",
          tainted: w.tainted,
          pending: { message, draft, gaps, about, closed },
          leaseUntil: now.toISOString(),
        })
        .where(eq(W.id, w.id));
      // The message leaves by a job: a crash here costs a few minutes, never the message or a second one.
      await core.jobs.sendInTx(tx, "pulse.look", {
        organizationId: person.organizationId,
        pulseId: person.id,
      });
      return null;
    },

    async turnDone({ organizationId, userId, eventId, outcome }: Parameters<PulseWakePort["turnDone"]>[0]) {
      await core.db.withTenant({ organizationId, userId }, async (tx) => {
        const now = clock({ organizationId, userId });
        const person = await lockPulse(tx, { userId });
        if (!person) return;
        const wake = await wakeOf(tx, eventId);
        if (wake?.state !== "running") return;
        await endedWithoutReport(tx, deps, person, wake, outcome, now);
      });
    },
  };
}

/**
 * Their confirmed profile says that nobody writes to them first: Pulse stays off as their own decision. The agent reads
 * what it says and the server that it exists, so words from outside cannot switch off somebody who never answered.
 */
async function leaveAlone(tx: Tx, deps: BackgroundDeps, person: PulsePerson, now: Date) {
  if (!person.agentId || !(await hasConfirmedProfile(tx, person.agentId, person.userId))) return;
  await decide(tx, deps, person, { state: "off", lookAt: null, wakeAt: null }, ["profile"], now, "system");
}

/** A person's Stop is their decision, never a failure. */
async function endedWithoutReport(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  w: PulseWake,
  outcome: AgentChannelTurnDone["outcome"],
  now: Date,
) {
  if (outcome === "stopped") await endWake(tx, deps, w, "cancelled", "person", now);
  else await failWake(tx, deps, person, w, "no_report", now);
}

/** Wakes that count against the day: every one that was not cancelled. */
export async function wakesOn(tx: Tx, pulseId: string, day: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(W)
    .where(and(eq(W.pulseId, pulseId), eq(W.day, day), ne(W.state, "cancelled")));
  return row?.n ?? 0;
}

/** Whether an open matter asked to be thought about by now. */
export async function matterDue(tx: Tx, pulseId: string, now: Date): Promise<boolean> {
  const [row] = await tx
    .select({ id: M.id })
    .from(M)
    .where(
      and(
        eq(M.pulseId, pulseId),
        eq(M.state, "open"),
        lte(M.lookAt, now.toISOString()),
        gt(M.expiresAt, now.toISOString()),
      ),
    )
    .limit(1);
  return !!row;
}
