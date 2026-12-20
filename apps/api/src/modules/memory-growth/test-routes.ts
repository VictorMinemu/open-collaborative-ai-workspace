import { Id } from "@ocw/contracts";
import { memoryGrowthSuggestions as g, memoryGrowthSettings as p, tenantOf } from "@ocw/db";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { conflict } from "../../lib/errors";
import type { GrowthRun } from "./evidence";
import type { GrowthDeps } from "./index";
import { expireGrowthForAgent } from "./retention";
import { claimGrowthWindow } from "./schedule";
import { readSettings } from "./settings";
import { DAY_MS, firstReviewAt } from "./windows";

/** This test clock is local to the fake stack. A caller can advance just their first
 * scheduled boundary once per enrollment or the next pending expiry. The clock follows the immutable window,
 * so the ordinary ids-only worker sees the same UTC day as the scheduling tick. */
export function registerGrowthTestRoutes(app: App, deps: GrowthDeps) {
  const { core } = deps;
  const env = core.env;
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/v1$/u.exec(env.OCW_AI_MOCK_BASE_URL)?.[1];
  if (
    env.OCW_TEST_ROUTES !== "on" ||
    !["test", "development"].includes(env.NODE_ENV) ||
    env.OCW_MODEL_PROVIDER !== "mock" ||
    !port ||
    Number(port) < 1024 ||
    Number(port) > 65535
  )
    return;
  app.post(
    "/test/memory-growth/advance",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: {
        hide: true,
        tags: ["test"],
        body: z.strictObject({
          agentId: Id,
          expectedVersion: z.number().int().positive(),
          until: z.literal("expiry").optional(),
        }),
        response: { 200: z.strictObject({ runId: Id }) },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { agentId, expectedVersion } = req.body;
        const pref = await readSettings(tx, deps, agentId);
        markDecided(req);
        const unavailable = () => conflict("There is no eligible review window.");
        if (
          !pref.enabled ||
          pref.revision !== expectedVersion ||
          pref.model?.backend !== "mock" ||
          !pref.enrolledAt ||
          !pref.nextRun
        )
          throw unavailable();
        if (req.body.until === "expiry") {
          const userId = tenantOf(tx).userId;
          if (!userId) throw unavailable();
          const [locked] = await tx
            .select({ id: p.agentId })
            .from(p)
            .where(
              and(
                eq(p.agentId, agentId),
                eq(p.ownerUserId, userId),
                eq(p.revision, expectedVersion),
                eq(p.enabled, true),
              ),
            )
            .for("update");
          if (!locked) throw unavailable();
          const [next] = await tx
            .select({ deadline: g.expiresAt, runId: g.runId })
            .from(g)
            .where(
              and(
                eq(g.agentId, agentId),
                eq(g.ownerUserId, userId),
                eq(g.state, "pending"),
                isNotNull(g.approvalRequestId),
                sql`${g.expiresAt}<=now()+interval '30 days'`,
              ),
            )
            .orderBy(asc(g.expiresAt), asc(g.id))
            .limit(1);
          if (!next) throw unavailable();
          await expireGrowthForAgent(tx, deps, agentId, next.deadline);
          return { runId: next.runId };
        }
        const boundary = new Date(pref.nextRun);
        if (
          firstReviewAt(new Date(pref.enrolledAt), pref.timeZone).getTime() !== boundary.getTime() ||
          Math.abs(boundary.getTime() - Date.now()) > DAY_MS + 2 * 3_600_000
        )
          throw unavailable();
        const runId = await claimGrowthWindow(tx, core, deps.perms, agentId, boundary, expectedVersion);
        if (!runId) throw unavailable();
        return { runId };
      }),
  );
  return (run: GrowthRun) => new Date(Math.max(Date.now(), Date.parse(run.windowEnd ?? run.createdAt)));
}
