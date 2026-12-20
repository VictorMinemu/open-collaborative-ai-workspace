import { setTimeout as delay } from "node:timers/promises";
import { WebEvalLatest } from "@ocw/contracts";
import { webEvalRuns as runs } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobContext, JobData } from "../../lib/jobs";
import { runSpanishCheck } from "./eval";
import { liveSearch } from "./search";
import { searchControls } from "./settings";

export async function handleWebEval(
  core: Pick<Core, "db" | "bus" | "env">,
  data: JobData<"web.eval">,
  ctx?: JobContext,
) {
  const { organizationId, runId } = data;
  const active = and(eq(runs.organizationId, organizationId), eq(runs.id, runId), eq(runs.status, "running"));
  const controls = await core.db.withTenant({ organizationId }, async (tx) => {
    const [row] = await tx.select({ id: runs.id }).from(runs).where(active);
    if (row) return searchControls(tx);
    return null;
  });
  if (!controls) return;
  try {
    const scores = await runSpanishCheck(
      async (item, i) => {
        ctx?.signal.throwIfAborted();
        // Pace both consumers for the public IP in addition to every adapter's shared token bucket.
        if (i >= 2 && !core.env.OCW_WEB_TEST_ORIGINS.size)
          await delay(5000, undefined, { signal: ctx?.signal });
        return liveSearch(core, organizationId, controls, item.question, {
          kind: item.kind,
          language: "es",
          interactive: false,
        });
      },
      async (done) => {
        const rows = await core.db.withTenant({ organizationId }, (tx) =>
          tx
            .update(runs)
            .set({ done: sql`greatest(${runs.done},${done})` })
            .where(active)
            .returning({ id: runs.id }),
        );
        if (!rows.length) throw new Error("Check is no longer active");
      },
    );
    const finishedAt = new Date().toISOString();
    const result = WebEvalLatest.parse({
      ...scores,
      state: "done",
      startedBy: null,
      total: 50,
      done: 50,
      finishedAt,
    });
    await core.db.withTenant({ organizationId }, (tx) =>
      tx.update(runs).set({ status: "done", result, finishedAt, done: 50 }).where(active),
    );
  } catch {
    await core.db.withTenant({ organizationId }, (tx) =>
      tx
        .update(runs)
        .set({ status: "failed", finishedAt: new Date().toISOString(), result: null })
        .where(active),
    );
  }
}
export function registerWebEvalJobs(core: Core) {
  core.jobs.work("web.eval", (data, ctx) => handleWebEval(core, data, ctx));
}
