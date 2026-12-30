import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS, type PulseChange, PulseSettings, pulseWhen } from "@ocw/contracts";
import { followUps as F, type Tx, tenantOf } from "@ocw/db";
import { and, count, eq, inArray, isNotNull } from "drizzle-orm";
import { badRequest, HttpError } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { confirmPulse, previewPulse, pulseView } from "./pulse";

/**
 * ADR-0184: Pulse asked for in the chat (`me.pulse`), on the agent the person is talking to. The same preview and
 * confirmation as its screen, as the person. The daily limit is only read here: a change keeps the one they set.
 */
export function pulseByChat(deps: BackgroundDeps) {
  const nowOf = (tx: Tx) => {
    const { organizationId, userId = null } = tenantOf(tx);
    return backgroundNow(deps.core, { organizationId, userId });
  };
  const usual = (saved: PulseSettings | null, timeZone: string | null, dailyMicros: number) =>
    saved ?? (timeZone ? { ...PULSE_DEFAULTS, timeZone, dailyMicros } : null);

  return {
    /** Null when this agent has no Pulse for this person: not theirs, disabled, or schedules are not allowed. */
    async read(tx: Tx, agentId: string, timeZone: string | null) {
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
        enabled: view.enabled,
        /** They had it on before: nothing to suggest to them. */
        everOn: view.version > 0,
        settings,
        when: settings && pulseWhen(settings),
        next: view.next,
        followUps: open?.n ?? 0,
        dailyMicros: view.balance.dailyMicros,
      };
    },
    async change(tx: Tx, agentId: string, change: PulseChange, timeZone: string | null): Promise<void> {
      const now = nowOf(tx);
      const view = await pulseView(tx, deps, agentId, now);
      const { enabled = view.enabled, ...hours } = change;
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
