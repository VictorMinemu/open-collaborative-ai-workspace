import {
  type AgentChannelPulse,
  type AgentChannelPulseResponse,
  PULSE_OWN_SENTENCES,
  PULSE_PAUSE_DAYS_MAX,
  type PulseLess,
  type PulseOwnRefusal,
  type PulseOwnSettings,
  PulsePlan,
  pulsePlanWhen,
} from "@ocw/contracts";
import { pulseMatters as M, pulsePeople as P, type Tx, tenantOf, pulseWakes as W } from "@ocw/db";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { PulseTalkPort } from "../../lib/pulse";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { agentLives, companyPulseOn } from "./human-pulse";
import { openMatters, pulseHistory } from "./pulse-facts";
import { introduceAt, isLess, localDay, nextPlanned } from "./pulse-plan";
import { endWake, lockPulse, type PulsePerson } from "./pulse-wakes";

/**
 * ADR-0198: the person's own Pulse, read and changed by talking. `less` applies at once, also after outside content,
 * because it can only take away. Everything else is `me.pulse` of `ocw_settings` (`pulse-chat.ts`). The caller holds the
 * lock of the person's row.
 */

const DAY_MS = 86_400_000;

/** The day it works again, while it is paused. */
export const pausedUntil = (person: PulsePerson, now: Date) =>
  person.pausedUntil && localDay(PulsePlan.parse(person.plan), now) < person.pausedUntil
    ? person.pausedUntil
    : null;

const settingsOf = (person: PulsePerson, now: Date): PulseOwnSettings => ({
  state: person.state,
  when: pulsePlanWhen(PulsePlan.parse(person.plan)),
  pausedUntil: pausedUntil(person, now),
});

type Change = Partial<
  Pick<PulsePerson, "state" | "agentId" | "conversationId" | "cardMessageId" | "newsAt" | "failures">
> &
  Partial<Pick<PulsePerson, "plan" | "pausedUntil" | "lookAt" | "wakeAt">>;

/** Stores what the person decided, with who and which settings, never their values. */
async function decide(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  to: Change,
  what: readonly string[],
  now: Date,
): Promise<PulsePerson> {
  const [saved] = await tx
    .update(P)
    .set({ ...to, decidedBy: "person", version: person.version + 1, updatedAt: now.toISOString() })
    .where(eq(P.id, person.id))
    .returning();
  if (!saved) throw new Error("a Pulse was not stored");
  await deps.core.audit.record(tx, {
    action: "background.pulse_changed",
    actorKind: "user",
    actorId: person.userId,
    userId: person.userId,
    agentId: saved.agentId,
    resourceType: "pulse",
    resourceId: person.id,
    metadata: { version: saved.version, state: saved.state, changed: [...what] },
  });
  return saved;
}

/** Off until they turn it on again. A wake at work, or a message that waits, ends here. */
export async function stopPulse(tx: Tx, deps: BackgroundDeps, person: PulsePerson, now: Date) {
  if (person.state === "off") return person;
  const saved = await decide(
    tx,
    deps,
    person,
    { state: "off", lookAt: null, wakeAt: null, pausedUntil: null },
    ["stop"],
    now,
  );
  const open = await tx
    .select()
    .from(W)
    .where(and(eq(W.pulseId, person.id), inArray(W.state, ["running", "reported"])))
    .for("update");
  for (const wake of open) await endWake(tx, deps, wake, "cancelled", "switched_off", now);
  return saved;
}

/** Turns it on, or changes its plan, as the person decided. `agentId` is the agent they said it to. */
export async function savePulse(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  {
    agentId,
    plan,
    resume,
    changed,
  }: { agentId: string; plan: PulsePlan; resume: boolean; changed: string[] },
  now: Date,
) {
  // The agent it had is gone: the one they are talking to takes it, with a chat of its own.
  const moved = !(await agentLives(tx, person.agentId));
  const [spoke] = await tx
    .select({ id: W.id })
    .from(W)
    .where(and(eq(W.pulseId, person.id), isNotNull(W.messageId)))
    .limit(1);
  const on = !moved && (person.state === "off" ? !!spoke : person.state === "on");
  return decide(
    tx,
    deps,
    person,
    {
      plan,
      state: on ? "on" : "waiting",
      lookAt: now.toISOString(),
      wakeAt: (on ? nextPlanned(plan, now) : introduceAt(plan, now, Math.random())).toISOString(),
      ...(moved ? { agentId, conversationId: null, cardMessageId: null } : {}),
      // What changed while it was off is not news.
      ...(person.state === "off" ? { failures: 0, newsAt: now.toISOString() } : {}),
      ...(resume ? { pausedUntil: null } : {}),
    },
    changed,
    now,
  );
}

/** What the person wants less of, or why it is not less. */
async function reduce(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  less: PulseLess,
  now: Date,
): Promise<PulsePerson | PulseOwnRefusal> {
  const { stop, pauseUntil, close, ...hours } = less;
  const changed = Object.keys(less).filter((key) => less[key as keyof PulseLess] !== undefined);
  const plan = PulsePlan.parse(person.plan);
  const next = PulsePlan.safeParse({ ...plan, ...hours });
  if (!next.success) return "invalid_hours";
  if (!isLess(plan, next.data)) return "not_less";
  const about = changed.filter((key) => key !== "stop" && key !== "close");
  if (person.state === "off" && about.length > 0 && !stop) return "pulse_off";
  if (pauseUntil !== undefined) {
    const today = localDay(plan, now);
    const latest = localDay(plan, new Date(now.getTime() + PULSE_PAUSE_DAYS_MAX * DAY_MS));
    if (pauseUntil <= today || pauseUntil > latest) return "invalid_day";
    // An earlier day than the one it has would bring it back sooner.
    if (pauseUntil < (pausedUntil(person, now) ?? "")) return "not_less";
  }
  if (close) {
    const these = and(eq(M.pulseId, person.id), eq(M.state, "open"), inArray(M.id, close));
    const found = await tx.select({ id: M.id }).from(M).where(these).for("update");
    if (found.length !== new Set(close).size) return "matter_not_found";
    await tx
      .update(M)
      .set({ state: "dropped", closedAt: now.toISOString(), updatedAt: now.toISOString() })
      .where(these);
  }
  if (stop) return stopPulse(tx, deps, person, now);
  return decide(
    tx,
    deps,
    person,
    {
      ...(Object.values(hours).some((v) => v !== undefined)
        ? {
            plan: next.data,
            ...(person.wakeAt && person.state === "on"
              ? { wakeAt: nextPlanned(next.data, now).toISOString() }
              : {}),
          }
        : {}),
      ...(pauseUntil ? { pausedUntil: pauseUntil } : {}),
    },
    changed,
    now,
  );
}

const refuse = (code: PulseOwnRefusal): AgentChannelPulseResponse => ({
  ok: false,
  code,
  sentence: PULSE_OWN_SENTENCES[code],
});

/** What the Agent Channel asks for the person's own turns. */
export function pulseTalk(
  deps: BackgroundDeps,
  clock: (who: { organizationId: string; userId: string }) => Date = (who) => backgroundNow(deps.core, who),
): PulseTalkPort {
  return {
    async mine(tx) {
      const { userId } = tenantOf(tx);
      if (!userId || !(await companyPulseOn(tx))) return null;
      const [row] = await tx.select({ conversationId: P.conversationId }).from(P).where(eq(P.userId, userId));
      return row ?? null;
    },
    async own(tx, input) {
      const { organizationId, userId } = tenantOf(tx);
      const person = userId && (await companyPulseOn(tx)) ? await lockPulse(tx, { userId }) : null;
      if (!person) return refuse("no_pulse");
      return ownPulse(tx, deps, person, input, clock({ organizationId, userId: person.userId }));
    },
  };
}

/** One call of `ocw_pulse`. A refusal changes nothing. */
async function ownPulse(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  input: AgentChannelPulse,
  now: Date,
): Promise<AgentChannelPulseResponse> {
  if (input.action === "less") {
    const out = await reduce(tx, deps, person, input.less, now);
    return typeof out === "string" ? refuse(out) : { ok: true, action: "less", pulse: settingsOf(out, now) };
  }
  const matters = await openMatters(tx, person.id);
  const { messages, tainted } = await pulseHistory(tx, { pulseId: person.id, userId: person.userId });
  return {
    ok: true,
    action: "read",
    pulse: {
      ...settingsOf(person, now),
      matters: matters.map(({ tainted: _, ...m }) => m),
      messages: messages.map(({ at, text, fate }) => ({ at, text, fate })),
    },
    outside: tainted || matters.some((m) => m.tainted),
  };
}
