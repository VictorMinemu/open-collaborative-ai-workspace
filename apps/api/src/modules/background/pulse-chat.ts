import { randomUUID } from "node:crypto";
import {
  PULSE_DEFAULTS,
  type PulseChange,
  PulsePlan,
  PulseSettings,
  pulsePlanWhen,
  pulseWhen,
} from "@ocw/contracts";
import { followUps as F, pulsePeople as P, type Tx, tenantOf } from "@ocw/db";
import { and, count, eq, inArray, isNotNull } from "drizzle-orm";
import { badRequest, HttpError } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { companyPulseOn } from "./human-pulse";
import { confirmPulse, previewPulse, pulseView } from "./pulse";
import { pausedUntil, savePulse, stopPulse } from "./pulse-own";
import { lockPulse } from "./pulse-wakes";

/** `person`: the one that writes to them by itself (ADR-0198). `follow_ups`: the one that looks at their follow-ups. */
type PulseShown =
  | { kind: "person"; enabled: boolean; when: string; pausedUntil: string | null }
  | {
      kind: "follow_ups";
      enabled: boolean;
      /** They had it on before: nothing to suggest to them. */
      everOn: boolean;
      /** Off, what turning it on would do. Null: their time zone is not known. */
      when: string | null;
      next: string[];
      followUps: number;
      dailyMicros: number;
    };

/**
 * ADR-0184: Pulse asked for in the chat (`me.pulse`), on the agent the person is talking to. The same preview and
 * confirmation as its screen, as the person. The daily limit is only read here: a change keeps the one they set.
 * ADR-0198: for a person whose agent writes to them by itself, the same words drive that Pulse instead.
 */
export function pulseByChat(deps: BackgroundDeps) {
  const nowOf = (tx: Tx) => {
    const { organizationId, userId = null } = tenantOf(tx);
    return backgroundNow(deps.core, { organizationId, userId });
  };
  const usual = (saved: PulseSettings | null, timeZone: string | null, dailyMicros: number) =>
    saved ?? (timeZone ? { ...PULSE_DEFAULTS, timeZone, dailyMicros } : null);
  const mine = async (tx: Tx) => {
    const { userId } = tenantOf(tx);
    if (!userId || !(await companyPulseOn(tx))) return null;
    const [row] = await tx.select().from(P).where(eq(P.userId, userId));
    return row ?? null;
  };

  /** The Pulse that writes to them. Null: it did not change it, because the person has the other one. */
  async function changeMine(tx: Tx, agentId: string, change: PulseChange): Promise<boolean> {
    const current = await mine(tx);
    const person = current && (await lockPulse(tx, { userId: current.userId }));
    if (!person) return false;
    const now = nowOf(tx);
    const { enabled, intervalMinutes, ...rest } = change;
    if (enabled === false) {
      await stopPulse(tx, deps, person, now);
      return true;
    }
    if (intervalMinutes !== undefined)
      throw badRequest(
        "Their Pulse chooses its own moments. Use messagesPerDay for how often it may write",
        "not_this_pulse",
      );
    if (person.state === "off" && !enabled)
      throw badRequest("Pulse is off. Add enabled true to turn it on with these hours", "pulse_off");
    const plan = PulsePlan.safeParse({ ...person.plan, ...rest });
    if (!plan.success) throw badRequest("Start and end can't be the same", "invalid_hours");
    await savePulse(
      tx,
      deps,
      person,
      { agentId, plan: plan.data, resume: enabled === true, changed: Object.keys(change) },
      now,
    );
    return true;
  }

  return {
    /** Null when this agent has no Pulse for this person: not theirs, disabled, or schedules are not allowed. */
    async read(tx: Tx, agentId: string, timeZone: string | null): Promise<PulseShown | null> {
      const own = await mine(tx);
      if (own)
        return {
          kind: "person",
          enabled: own.state !== "off",
          when: pulsePlanWhen(PulsePlan.parse(own.plan)),
          pausedUntil: pausedUntil(own, nowOf(tx)),
        };
      const view = await pulseView(tx, deps, agentId, nowOf(tx)).catch((err: unknown) => {
        if (err instanceof HttpError && err.statusCode === 404) return null;
        throw err;
      });
      if (!view) return null;
      const [open] = await tx
        .select({ n: count() })
        .from(F)
        .where(and(eq(F.agentId, agentId), inArray(F.status, ["active", "ready"]), isNotNull(F.confirmedAt)));
      const settings = usual(view.settings, timeZone, view.balance.dailyMicros);
      return {
        kind: "follow_ups",
        enabled: view.enabled,
        everOn: view.version > 0,
        when: settings && pulseWhen(settings),
        next: view.next,
        followUps: open?.n ?? 0,
        dailyMicros: view.balance.dailyMicros,
      };
    },
    async change(tx: Tx, agentId: string, change: PulseChange, timeZone: string | null): Promise<void> {
      if (await changeMine(tx, agentId, change)) return;
      const now = nowOf(tx);
      const view = await pulseView(tx, deps, agentId, now);
      const { enabled = view.enabled, messagesPerDay, ...hours } = change;
      if (messagesPerDay !== undefined)
        throw badRequest(
          "This Pulse looks at follow-ups at fixed times. Use intervalMinutes for how often",
          "not_this_pulse",
        );
      if (!enabled) {
        if (change.enabled === undefined)
          throw badRequest("Pulse is off. Add enabled true to turn it on with these hours", "pulse_off");
        if (view.enabled)
          await confirmPulse(
            tx,
            deps,
            agentId,
            { action: "disable", requestId: randomUUID(), expectedVersion: view.version },
            now,
          );
        return;
      }
      const { dailyMicros } = view.balance;
      const base = usual(view.settings, hours.timeZone ?? timeZone, dailyMicros);
      if (!base)
        throw badRequest(
          "Their time zone is not known. Ask where they are and pass timeZone",
          "time_zone_needed",
        );
      const settings = PulseSettings.safeParse({ ...base, ...hours, dailyMicros });
      if (!settings.success) throw badRequest("Start and end can't be the same", "invalid_hours");
      const review = {
        settings: settings.data,
        expectedVersion: view.version,
        expectedLimitVersion: view.limitVersion,
      };
      const { actionHash } = await previewPulse(tx, deps, agentId, review, now);
      await confirmPulse(
        tx,
        deps,
        agentId,
        { ...review, action: "enable", actionHash, requestId: randomUUID() },
        now,
      );
    },
  };
}
export type PulseByChat = ReturnType<typeof pulseByChat>;
