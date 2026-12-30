import { hasChatSecret, PULSE_JUDGE_LIMITS, PulsePlan } from "@ocw/contracts";
import { pulsePeople as P, type Tx, pulseWakes as W } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { PulseCheckRequest, PulseVerdict } from "../ai-chat";
import type { BackgroundDeps } from "./access";
import type { BackgroundActor } from "./occurrences";
import {
  firstWords,
  openMatters,
  pulseHistory,
  pulseLedger,
  readPulseThings,
  saidLately,
} from "./pulse-facts";
import { localDay, nextOpening, nextPlanned } from "./pulse-plan";
import {
  atWork,
  checkPending,
  endWake,
  failWake,
  localClock,
  lockPulse,
  matterDue,
  PULSE_FAILURES,
  type PulsePerson,
  type PulseWake,
  pulseBar,
  sendPending,
  startWake,
  wakesOn,
} from "./pulse-wakes";

/**
 * ADR-0198: one look, as the person. A look costs no model unless something is new or a message waits to be sent; then a
 * small model answers one closed question, outside any transaction, and what it answers is acted on only after everything
 * is read again.
 */
export async function lookPulse(deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  const { db } = deps.core;
  const question = await db.withTenant(actor, (tx) => decide(tx, deps, actor, id, now));
  if (!question) return;
  const verdict = (await deps.judgePulse?.(question)) ?? null;
  if (question.input.ask === "second_look")
    await db.withTenant(actor, (tx) => answerPending(tx, deps, actor, id, question.subjectId, verdict, now));
  else if (verdict === "now") await db.withTenant(actor, (tx) => wakeForNews(tx, deps, actor, id, now));
}

const openWake = async (tx: Tx, pulseId: string): Promise<PulseWake | null> => {
  const [w] = await tx
    .select()
    .from(W)
    .where(and(eq(W.pulseId, pulseId), inArray(W.state, ["running", "reported"])))
    .for("update");
  return w ?? null;
};

const plans = (tx: Tx, id: string) => (to: { lookAt?: Date; wakeAt?: Date }) =>
  tx
    .update(P)
    .set({
      ...(to.lookAt ? { lookAt: to.lookAt.toISOString() } : {}),
      ...(to.wakeAt ? { wakeAt: to.wakeAt.toISOString() } : {}),
    })
    .where(eq(P.id, id));

/** Everything a look can settle by itself. What is left is one question for a small model. */
async function decide(
  tx: Tx,
  deps: BackgroundDeps,
  actor: BackgroundActor,
  id: string,
  now: Date,
): Promise<PulseCheckRequest | null> {
  const { userId, agentId } = actor;
  const person = await lockPulse(tx, { userId, pulseId: id });
  if (!person) return null;
  const open = await openWake(tx, id);
  // First what already happened: a message that waits is sent, or its reason stored, whatever changed meanwhile.
  if (open?.state === "reported") return secondLook(tx, deps, person, open, now);
  if (await pulseBar(tx, deps, person, agentId)) return null;
  const plan = PulsePlan.parse(person.plan);
  const move = plans(tx, id);
  if (!(await atWork(tx, deps, person, now))) {
    await move({ lookAt: nextOpening(plan, now) });
    return null;
  }
  if (open) {
    if (new Date(open.leaseUntil) > now) return null;
    await failWake(tx, deps, person, open, "lost", now);
    // The next look starts from the new count.
    return null;
  }
  const planned = !!person.wakeAt && new Date(person.wakeAt) <= now;
  const day = localDay(plan, now);
  const rested = person.failures < PULSE_FAILURES;
  const due = planned || (person.state === "on" && rested && (await matterDue(tx, id, now)));
  if (!due && (person.state !== "on" || !rested)) return null;
  if ((await wakesOn(tx, id, day)) >= plan.wakesPerDay) {
    if (planned) await move({ wakeAt: nextOpening(plan, now) });
    return null;
  }
  if (due) {
    await startWake(tx, deps, actor, person, person.state === "waiting" ? "introduction" : "planned", now);
    return null;
  }

  const reads = person.readsDay === day ? person.reads : 0;
  if (reads >= PULSE_JUDGE_LIMITS.readsPerDay) return null;
  const { things } = await readPulseThings(tx, deps, { userId, agentId, chatId: person.conversationId }, now);
  const since = new Date(person.newsAt).getTime();
  const late = things.filter((t) => Date.parse(t.at) > since);
  const told = await pulseLedger(deps.core, { ...actor, pulseId: id }).told(tx, late);
  const fresh = late.filter((t) => !told.has(t.key));
  if (!fresh.length) return null;
  const words = await firstWords(tx, fresh);
  // Asked once: what the answer leaves out is told to the next planned wake, never asked again.
  await tx
    .update(P)
    .set({ newsAt: now.toISOString(), readsDay: day, reads: reads + 1 })
    .where(eq(P.id, id));
  return {
    ...actor,
    subjectId: id,
    occasion: now.toISOString(),
    input: {
      ask: "first_read",
      localTime: localClock(plan, now),
      nextPlanned: localClock(plan, person.wakeAt ? new Date(person.wakeAt) : nextPlanned(plan, now)),
      items: fresh.map(({ href: _, ...item }) => ({
        ...item,
        new: true,
        words: words.get(item.key) ?? null,
      })),
    },
  };
}

/** The checks first, so that a model is asked only about a message that could leave. */
async function secondLook(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  wake: PulseWake,
  now: Date,
): Promise<PulseCheckRequest | null> {
  const check = await checkPending(tx, deps, person, wake, now);
  if (check.refused) {
    await endWake(tx, deps, wake, check.refused.state, check.refused.reason, now);
    return null;
  }
  // The introduction is expected and says what Pulse is: there is nothing to judge.
  if (wake.cause === "introduction" || !wake.pending?.message) {
    await sendPending(tx, deps, person, wake, check, "unchecked", now);
    return null;
  }
  // A secret goes neither to the small model nor to the chat. Anything around it is left out, so that a check is never
  // skipped because of what somebody once wrote.
  if (hasChatSecret(`${wake.pending.message}\n${wake.pending.draft ?? ""}`)) {
    await endWake(tx, deps, wake, "done", "held", now);
    return null;
  }
  const { messages: earlier } = await pulseHistory(tx, { pulseId: person.id, userId: person.userId });
  const said = await saidLately(
    tx,
    { userId: person.userId, agentId: wake.agentId },
    now,
    PULSE_JUDGE_LIMITS.saidMax,
  );
  const matters = await openMatters(tx, person.id);
  return {
    organizationId: person.organizationId,
    userId: person.userId,
    subjectId: wake.id,
    occasion: "send",
    input: {
      ask: "second_look",
      localTime: localClock(PulsePlan.parse(person.plan), now),
      message: wake.pending.message,
      draft: wake.pending.draft,
      about: check.about,
      said: said.filter((s) => !hasChatSecret(s.text)),
      matters: matters.flatMap(({ tainted: _, ...m }) =>
        hasChatSecret(`${m.what}\n${m.why ?? ""}`) ? [] : [m],
      ),
      earlier: earlier.filter((m) => !hasChatSecret(`${m.text}\n${m.answer ?? ""}`)),
    },
  };
}

async function answerPending(
  tx: Tx,
  deps: BackgroundDeps,
  actor: BackgroundActor,
  id: string,
  wakeId: string,
  verdict: PulseVerdict | null,
  now: Date,
) {
  const person = await lockPulse(tx, { userId: actor.userId, pulseId: id });
  if (!person) return;
  const wake = await openWake(tx, id);
  // Another look finished it, or the person stopped it, while the small model thought.
  if (wake?.id !== wakeId || wake.state !== "reported") return;
  const check = await checkPending(tx, deps, person, wake, now);
  if (check.refused) await endWake(tx, deps, wake, check.refused.state, check.refused.reason, now);
  else if (verdict === "wait") {
    await endWake(tx, deps, wake, "done", "held", now, { verdict });
    await tx.update(P).set({ failures: 0 }).where(eq(P.id, id));
  } else await sendPending(tx, deps, person, wake, check, verdict === "send" ? "send" : "unchecked", now);
}

async function wakeForNews(tx: Tx, deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  const person = await lockPulse(tx, { userId: actor.userId, pulseId: id });
  if (person?.state !== "on" || (await pulseBar(tx, deps, person, actor.agentId))) return;
  const plan = PulsePlan.parse(person.plan);
  if (!(await atWork(tx, deps, person, now)) || (await openWake(tx, id))) return;
  if ((await wakesOn(tx, id, localDay(plan, now))) >= plan.wakesPerDay) return;
  await startWake(tx, deps, actor, person, "news", now);
}
