import {
  type AgentChannelPulse,
  type AgentChannelPulseResponse,
  PULSE_OWN_SENTENCES,
  PULSE_PAUSE_DAYS_MAX,
  PULSE_REPORT_LIMITS,
  type PulseLess,
  type PulseOwnRefusal,
  type PulseOwnSettings,
  type PulseOwnView,
  type PulsePending,
  PulsePlan,
  pulsePlanWhen,
} from "@ocw/contracts";
import { pulseEnrollments as E, pulseMatters as M, type Tx, tenantOf, pulseWakes as W } from "@ocw/db";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { PulseTalkPort } from "../../lib/pulse";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { agentLives, myPulse } from "./human-pulse";
import { decide } from "./pulse-decide";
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

/**
 * Off until they turn it on again. A wake at work, or a message that waits, ends here, and so does ADR-0068's Pulse,
 * which would go on the day the company turns this one off.
 */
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
  await tx
    .update(E)
    .set({ version: sql`${E.version}+1`, enabled: false, nextDueAt: null, stoppedAt: now.toISOString() })
    .where(and(eq(E.userId, person.userId), eq(E.enabled, true)));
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
    pausedUntil,
    changed,
  }: {
    agentId: string;
    plan: PulsePlan;
    /** Absent: a pause they have stays. */
    pausedUntil?: string | null;
    changed: string[];
  },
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
      ...(pausedUntil !== undefined ? { pausedUntil } : {}),
    },
    changed,
    now,
  );
}

/** From the day after today, at most `PULSE_PAUSE_DAYS_MAX` days away. */
export function isPauseDay(plan: PulsePlan, day: string, now: Date): boolean {
  const latest = localDay(plan, new Date(now.getTime() + PULSE_PAUSE_DAYS_MAX * DAY_MS));
  return day > localDay(plan, now) && day <= latest;
}

/** False: one of them is not an open matter of theirs, and nothing changes. */
async function closeMatters(tx: Tx, pulseId: string, ids: string[], as: "done" | "dropped", now: Date) {
  const these = and(eq(M.pulseId, pulseId), eq(M.state, "open"), inArray(M.id, ids));
  const found = await tx.select({ id: M.id }).from(M).where(these).for("update");
  if (found.length !== new Set(ids).size) return false;
  await tx
    .update(M)
    .set({ state: as, closedAt: now.toISOString(), updatedAt: now.toISOString() })
    .where(these);
  return true;
}

/** One matter closed by its person on the page of Pulse. */
export async function closeMatter(
  tx: Tx,
  deps: BackgroundDeps,
  person: PulsePerson,
  { matterId, as }: { matterId: string; as: "done" | "dropped" },
  now: Date,
): Promise<boolean> {
  if (!(await closeMatters(tx, person.id, [matterId], as, now))) return false;
  await decide(tx, deps, person, {}, ["close"], now);
  return true;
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
    if (!isPauseDay(plan, pauseUntil, now)) return "invalid_day";
    // An earlier day than the one it has would bring it back sooner.
    if (pauseUntil < (pausedUntil(person, now) ?? "")) return "not_less";
  }
  if (close && !(await closeMatters(tx, person.id, close, "dropped", now))) return "matter_not_found";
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
    mine: myPulse,
    async own(tx, input) {
      const { organizationId, userId } = tenantOf(tx);
      const person = userId && (await myPulse(tx)) ? await lockPulse(tx, { userId }) : null;
      if (!person) return refuse("no_pulse");
      return ownPulse(tx, deps, person, input, clock({ organizationId, userId: person.userId }));
    },
  };
}

/**
 * What the agent wrote, for a turn in any of its chats. The rule of an unfinished draft (`unfinished-draft.ts`) holds
 * only in the chat that showed it, so nowhere else does the agent get one to copy.
 */
function toldOf(p: PulsePending | null): Pick<PulseOwnView["messages"][number], "text" | "draft"> {
  const message = p?.message ?? "";
  if (!p?.draft) return { text: message, draft: null };
  const text = `${message}\n\n${p.draft}`;
  return p.gaps.length || text.length > PULSE_REPORT_LIMITS.messageMax
    ? { text: message, draft: "left_out" }
    : { text, draft: "whole" };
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
  const history = await pulseHistory(tx, { pulseId: person.id, userId: person.userId }, "sent");
  return {
    ok: true,
    action: "read",
    pulse: {
      ...settingsOf(person, now),
      matters: matters.map(({ tainted: _, ...m }) => m),
      messages: history.messages.map(({ at, fate }, i) => ({
        at,
        ...toldOf(history.pending[i] ?? null),
        fate,
      })),
    },
    outside: history.tainted || matters.some((m) => m.tainted),
  };
}
