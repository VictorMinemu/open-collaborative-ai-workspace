import { Id, IsoDateTime } from "@ocw/contracts";
import { followUps as F, pulseEnrollments as P, backgroundOccurrences as Q } from "@ocw/db";
import { and, eq, inArray, lte, or } from "drizzle-orm";
import { z } from "zod";
import { type App, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { type BackgroundDeps, requireOwner } from "./access";
import { advanceTestClock, canUseBackgroundClock } from "./clock";
import type { BackgroundHandlers } from "./jobs";
import { claimDuePulse } from "./occurrences";
import { advancePulse } from "./pulse-window";
import { queueFollowUp } from "./source-events";

export { canUseBackgroundClock } from "./clock";

/** No global queue drain or cross-tenant clock. Only this user's synthetic personal bot is eligible. */
export function registerBackgroundTestRoutes(
  app: App,
  deps: BackgroundDeps,
  review?: BackgroundHandlers["review"],
) {
  const { core } = deps;
  if (!canUseBackgroundClock(core.env)) return;
  app.post(
    "/test/background/:agentId/advance",
    {
      config: { authz: "user" },
      preHandler: [core.identity.requireUser],
      schema: {
        hide: true,
        tags: ["test"],
        params: z.strictObject({ agentId: Id }),
        body: z.strictObject({
          minutes: z
            .int()
            .min(0)
            .max(31 * 1440),
        }),
        response: { 200: z.strictObject({ at: IsoDateTime, due: z.int().nonnegative() }) },
      },
    },
    async (req) => {
      const who = tenant(req),
        { agentId } = req.params;
      const { actor, now, due } = await core.db.withTenant(who, async (tx) => {
        const { organizationId, userId, bot } = await requireOwner(tx, deps, agentId, req);
        if (bot.modelProvider !== "mock") throw notFound();
        const actor = { organizationId, userId, agentId };
        const now = advanceTestClock(core, actor, req.body.minutes),
          when = now.toISOString();
        const [pulse] = await tx
          .select({ id: P.id })
          .from(P)
          .where(and(eq(P.agentId, agentId), eq(P.enabled, true), lte(P.nextDueAt, when)));
        const follow = await tx
          .select({ id: F.id })
          .from(F)
          .where(
            and(
              eq(F.agentId, agentId),
              inArray(F.status, ["active", "ready"]),
              or(lte(F.nextReviewAt, when), lte(F.nextReminderAt, when), lte(F.pendingAt, when)),
            ),
          )
          .orderBy(F.id)
          .limit(100);
        let due = 0;
        if (pulse && (await claimDuePulse(tx, core, pulse.id, now, advancePulse))) due++;
        for (const { id } of follow) if (await queueFollowUp(tx, deps, id, now, { kind: "calendar" })) due++;
        return { actor, now, due };
      });
      if (review) {
        // The same lease claim arbitrates with a job already delivered by pg-boss.
        for (let pass = 0; pass < 2; pass++) {
          const ids = await core.db.withTenant(actor, (tx) =>
            tx
              .select({ id: Q.id })
              .from(Q)
              .where(and(eq(Q.agentId, agentId), eq(Q.state, "queued")))
              .orderBy(Q.id)
              .limit(100),
          );
          if (!ids.length) break;
          for (const { id } of ids) await review(actor, id, now);
        }
      }
      return { at: now.toISOString(), due };
    },
  );
}
