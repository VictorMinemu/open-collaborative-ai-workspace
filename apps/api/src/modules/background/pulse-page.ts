import {
  type ChangeMyPulse,
  MyPulseView,
  PULSE_PAUSE_DAYS_MAX,
  type PulseMissing,
  PulsePlan,
} from "@ocw/contracts";
import { agentOnboarding, agents, personPreferences, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { type BackgroundDeps, requireOwner } from "./access";
import { agentLives, companyPulseOn, myPulse } from "./human-pulse";
import { openMatters, pulseHistory } from "./pulse-facts";
import { closeMatter, isPauseDay, pausedUntil, savePulse, stopPulse } from "./pulse-own";
import { lockPulse, type PulsePerson } from "./pulse-wakes";

/**
 * ADR-0198: the person's own page of Pulse. What they press here is their decision, so more needs no card: it is the way
 * that stays open whatever other people's words said in the chat.
 */

/** In the order in which they would solve it. `pulse_candidates` signs up who lacks nothing. */
async function missing(tx: Tx, userId: string, agentId: string): Promise<PulseMissing> {
  if (!(await companyPulseOn(tx))) return "company_off";
  const [bot] = await tx.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
  if (bot?.status !== "ready") return "agent";
  const [interview] = await tx
    .select({ status: agentOnboarding.status })
    .from(agentOnboarding)
    .where(
      and(
        eq(agentOnboarding.agentId, agentId),
        eq(agentOnboarding.ownerUserId, userId),
        eq(agentOnboarding.status, "running"),
      ),
    );
  if (interview) return "interview";
  const [person] = await tx
    .select({ timeZone: personPreferences.timeZone })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId));
  return person?.timeZone ? "soon" : "time_zone";
}

async function show(tx: Tx, person: PulsePerson, now: Date): Promise<MyPulseView> {
  const [agent] = person.agentId
    ? await tx
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.id, person.agentId), isNull(agents.deletedAt)))
    : [];
  const matters = await openMatters(tx, person.id);
  const { messages } = await pulseHistory(tx, { pulseId: person.id, userId: person.userId }, "sent");
  const paused = pausedUntil(person, now);
  return MyPulseView.parse({
    missing: null,
    pulse: {
      version: person.version,
      state: person.state,
      agent: agent && (await agentLives(tx, agent.id)) ? agent : null,
      plan: person.plan,
      pausedUntil: paused,
      conversationId: person.conversationId,
      next: person.wakeAt && person.state !== "off" && !paused ? new Date(person.wakeAt).toISOString() : null,
      matters: matters.map(({ tainted: _, ...matter }) => matter),
      messages: messages.flatMap(({ at, text, fate }) =>
        fate === "unseen" || fate === "read" || fate === "answered" ? [{ at, text, fate }] : [],
      ),
    },
  });
}

export async function myPulsePage(tx: Tx, deps: BackgroundDeps, agentId: string, now: Date) {
  const { userId } = await requireOwner(tx, deps, agentId, deps.req);
  const person = await myPulse(tx);
  return person
    ? show(tx, person, now)
    : MyPulseView.parse({ missing: await missing(tx, userId, agentId), pulse: null });
}

const HOURS = ["days", "start", "end", "timeZone", "messagesPerDay"] as const;

export async function changeMyPulse(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  { version, change }: ChangeMyPulse,
  now: Date,
): Promise<MyPulseView> {
  const { userId } = await requireOwner(tx, deps, agentId, deps.req);
  const person = (await myPulse(tx)) && (await lockPulse(tx, { userId }));
  if (!person) throw notFound("Pulse is not on here", "no_pulse");
  if (person.version !== version) throw conflict("Pulse changed. Look at it again.", "pulse_changed");
  const plan = PulsePlan.parse(person.plan);
  if (change.kind === "close") {
    if (!(await closeMatter(tx, deps, person, change, now)))
      throw notFound("That matter is no longer open", "matter_not_found");
  } else if (change.kind === "off") await stopPulse(tx, deps, person, now);
  else if (change.kind === "on")
    await savePulse(tx, deps, person, { agentId, plan, pausedUntil: null, changed: ["enabled"] }, now);
  else if (person.state === "off") throw badRequest("Pulse is off. Turn it on first", "pulse_off");
  else if (change.kind === "pause") {
    if (change.until !== null && !isPauseDay(plan, change.until, now))
      throw badRequest(
        `The pause ends on a day after today, at most ${PULSE_PAUSE_DAYS_MAX} days away`,
        "invalid_day",
      );
    await savePulse(tx, deps, person, { agentId, plan, pausedUntil: change.until, changed: ["pause"] }, now);
  } else {
    const { kind: _, ...hours } = change;
    const next = PulsePlan.safeParse({ ...plan, ...hours, days: [...hours.days].sort((a, b) => a - b) });
    if (!next.success) throw badRequest("Start and end can't be the same", "invalid_hours");
    const changed = HOURS.filter((key) => JSON.stringify(plan[key]) !== JSON.stringify(next.data[key]));
    if (changed.length) await savePulse(tx, deps, person, { agentId, plan: next.data, changed }, now);
  }
  const saved = await myPulse(tx);
  if (!saved) throw notFound();
  return show(tx, saved, now);
}
