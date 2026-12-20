import { WebEvalLatest, WebEvalStartResponse } from "@ocw/contracts";
import { orgMembers, webEvalRuns as runs } from "@ocw/db";
import { and, desc, eq } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { requireWeb } from "./search";

export function registerWebResearchEvalRoutes(app: App, core: Core, perms: PermissionService) {
  const manage = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
    preHandler: perms.requirePermission("bot.manage"),
  };
  app.get(
    "/web-research/eval/latest",
    { ...manage, schema: { tags: ["web-research"], response: { 200: WebEvalLatest } } },
    async (req) => {
      const { organizationId } = authOf(req);
      return core.db.withTenant(tenant(req), async (tx) => {
        const [row] = await tx
          .select({ run: runs, startedBy: orgMembers.displayName })
          .from(runs)
          .leftJoin(
            orgMembers,
            and(eq(orgMembers.organizationId, runs.organizationId), eq(orgMembers.userId, runs.startedBy)),
          )
          .where(eq(runs.organizationId, organizationId))
          .orderBy(desc(runs.startedAt))
          .limit(1);
        if (!row) return WebEvalLatest.parse({ state: "never", total: 50, startedBy: null });
        const { run, startedBy } = row;
        return WebEvalLatest.parse({
          ...run.result,
          state: run.status,
          total: 50,
          done: run.done,
          startedBy,
          finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : undefined,
          reason: run.status === "failed" ? "The check could not finish. Try again." : undefined,
        });
      });
    },
  );
  app.post(
    "/web-research/eval",
    { ...manage, schema: { tags: ["web-research"], response: { 200: WebEvalStartResponse } } },
    async (req) => {
      requireWeb(core);
      const { organizationId, userId, sessionId } = authOf(req);
      return core.db.withTenant(tenant(req), async (tx) => {
        const [run] = await tx
          .insert(runs)
          .values({ organizationId, status: "running", startedBy: userId })
          .onConflictDoNothing()
          .returning({ id: runs.id });
        if (!run) throw new HttpError(409, "eval_running", "A check is already running.");
        const runId = run.id;
        const job = await core.jobs.sendInTx(tx, "web.eval", { organizationId, runId });
        if (!job) throw new HttpError(503, "eval_unavailable", "The check could not be scheduled.");
        await core.audit.record(tx, {
          action: "web_research.eval_start",
          resourceType: "web_eval_run",
          resourceId: runId,
          sessionId,
          metadata: { runId },
        });
        return { runId };
      });
    },
  );
}
