import type { AppReviewSettings } from "@ocw/contracts";
import { apps, projects } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { ApiModule } from "../../core";
import type { AppReviewPort } from "../automation";
import {
  followDecisions,
  giveUp,
  lastNight,
  liveReview,
  openNight,
  type ReviewDeps,
  reachable,
  readAnswer,
  startNext,
} from "./night";
import { holdReview } from "./rows";
import { tellMorning } from "./tell";

const BATCH = 200;

export interface AppReviewModule extends ApiModule {
  /** What the scheduler needs of a review. */
  port: AppReviewPort;
  /** Takes one person's review of one app as far as it goes now. */
  advance(p: { organizationId: string; userId: string; appId: string }, now?: Date): Promise<void>;
  /** Every review with something to do. */
  tick(now?: Date): Promise<number>;
}

/** The night review of a mini app (ADR-0186). */
export function createAppReviewModule(deps: ReviewDeps): AppReviewModule {
  const { core } = deps;
  const names = async (tx: Parameters<AppReviewPort["names"]>[0], s: AppReviewSettings) => {
    const [app] = await tx.select({ name: apps.name }).from(apps).where(eq(apps.id, s.appId));
    const [project] = await tx
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, s.projectId));
    return { appName: app?.name ?? "", projectName: project?.name.slice(0, 200) ?? "" };
  };

  /** Each step commits by itself: trouble while telling does not undo what was found. */
  async function advance(
    { organizationId, userId, appId }: Parameters<AppReviewModule["advance"]>[0],
    now = new Date(),
  ) {
    const step = <T>(run: (tx: Parameters<typeof followDecisions>[0]) => Promise<T>) =>
      core.db.withTenant({ organizationId, userId }, async (tx) => {
        await holdReview(tx, appId);
        return run(tx);
      });
    await step((tx) => followDecisions(tx, deps, appId));
    const goes = await step(async (tx) => {
      const live = await liveReview(tx, deps, appId);
      if (live === "ended") await giveUp(tx, deps, appId);
      if (typeof live === "string") return false;
      await readAnswer(tx, deps, live, now);
      return true;
    });
    if (!goes) return;
    const busy = await step(async (tx) => {
      const [live, night] = [await liveReview(tx, deps, appId), await lastNight(tx, appId)];
      return typeof live !== "string" && night ? startNext(tx, deps, live, night, now) : false;
    });
    await step(async (tx) => {
      const [live, night] = [await liveReview(tx, deps, appId), await lastNight(tx, appId)];
      if (typeof live !== "string" && night) await tellMorning(tx, deps, live, night, busy, now);
    });
  }

  async function tick(now = new Date()) {
    const { rows } = await core.db.pool.query<{ organization_id: string; user_id: string; app_id: string }>(
      "select organization_id,user_id,app_id from app.due_app_work($1)",
      [BATCH],
    );
    for (const r of rows)
      await advance({ organizationId: r.organization_id, userId: r.user_id, appId: r.app_id }, now).catch(
        (err: Error) => core.log.warn({ appId: r.app_id, err: { name: err.name } }, "app review step failed"),
      );
    return rows.length;
  }

  return {
    name: "app-review",
    advance,
    tick,
    port: {
      fire: openNight(deps),
      names,
      async refusal(tx, s) {
        const here = await reachable(tx, deps, s);
        return here
          ? null
          : "Pick an app you can change, one of its lists, and a project where you can start sessions.";
      },
    },
    register() {
      core.jobs.schedule("app_review.tick", "* * * * *");
      core.jobs.work("app_review.tick", async () => {
        await tick();
      });
      core.jobs.work("app_review.advance", (p) => advance(p), { localConcurrency: 2 });
    },
  };
}

export { createAskForReview } from "./ask";
