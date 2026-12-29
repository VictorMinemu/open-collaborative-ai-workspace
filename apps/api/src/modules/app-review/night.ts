import {
  APP_REVIEW_LIMITS,
  type AppCollection,
  type AppReviewSettings,
  type AppWorkState,
  answerJson,
  LookAnswer,
  SortAnswer,
  WORK_ZONE_PROPOSAL_LIMITS,
} from "@ocw/contracts";
import {
  approvalRequests,
  appWork,
  automations,
  type Tx,
  tenantOf,
  workSessions,
  workZoneProposals,
} from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { markRunAnswered } from "../agent-channel";
import { type Apps, type OpenApp, openApp } from "../apps";
import { type AppReviewPort, type AutomationRow, decideRunAuthority, nextRunAfter } from "../automation";
import type { PermissionService } from "../organization";
import type { ReadOnlySessions, WorkZoneProposalService } from "../work-session";
import { lookPrompt, sortPrompt } from "./prompts";
import {
  entryOf,
  forgetRows,
  freshRows,
  holdReview,
  labelOf,
  markRows,
  moveRows,
  OPEN,
  rowsOf,
  takeRows,
  type Work,
} from "./rows";

/**
 * The night review of a mini app (ADR-0173). A run of the automation opens a night; from there every step is taken from
 * the rows, one at a time, so a restart loses nothing: read and group the new entries, investigate what is worth it,
 * leave the findings for the morning, and follow what the person decides. No agent with tools ever reads an entry: a
 * session that can only read does, and what it says is stored as text for a person to judge.
 */

export interface ReviewDeps {
  core: Core;
  perms: PermissionService;
  apps: Apps;
  sessions: ReadOnlySessions;
  proposals: Pick<WorkZoneProposalService, "proposeFinding">;
}

type Project = NonNullable<Awaited<ReturnType<ReadOnlySessions["project"]>>>;
/** A review whose person may still have it, as it is now. */
export interface Live {
  a: AutomationRow;
  s: AppReviewSettings;
  open: OpenApp;
  collection: AppCollection;
  project: Project;
}

const MINUTE = 60_000;

/** Gone from this person: the app, its right to change it, the list or the project. */
export async function reachable(tx: Tx, deps: ReviewDeps, s: AppReviewSettings) {
  const open = await openApp(tx, s.appId).catch(() => null);
  if (!open || (open.role !== "owner" && open.role !== "edit")) return null;
  const collection = open.collections.find((c) => c.key === s.collection);
  const project = collection && (await deps.sessions.project(tx, s.projectId));
  return collection && project ? { open, collection, project } : null;
}

const nightsOf = (tx: Tx, appId: string) =>
  tx
    .select()
    .from(appWork)
    .where(and(eq(appWork.appId, appId), eq(appWork.kind, "sort"), ne(appWork.state, "dropped")))
    .orderBy(desc(appWork.createdAt), desc(appWork.id));
export const lastNight = async (tx: Tx, appId: string): Promise<Work | null> =>
  (await nightsOf(tx, appId).limit(1))[0] ?? null;

export async function change(tx: Tx, w: Pick<Work, "id">, set: Partial<typeof appWork.$inferInsert>) {
  const [after] = await tx
    .update(appWork)
    .set({ ...set, updatedAt: sql`now()` })
    .where(eq(appWork.id, w.id))
    .returning();
  return after as Work;
}

async function closeLook(tx: Tx, deps: ReviewDeps, w: Work) {
  if (w.lookSessionId) await deps.sessions.close(tx, w.lookSessionId);
}

// ---------------------------------------------------------------- a night opens

/** The next `tellAt`, today when the run itself is at that time. */
function tellTime(a: AutomationRow, s: AppReviewSettings, from: Date): Date {
  const [hour, minute] = s.tellAt.split(":").map(Number);
  return nextRunAfter(
    { cron: `${minute} ${hour} * * *`, timeZone: a.timeZone ?? "UTC" },
    new Date(from.getTime() - MINUTE),
  );
}

export function openNight(deps: ReviewDeps): AppReviewPort["fire"] {
  return async (tx, { run, automation: a }, now) => {
    const s = a.appReview;
    const { organizationId, userId } = tenantOf(tx);
    if (!s || !userId) return "source_unavailable";
    await holdReview(tx, s.appId);
    const here = await reachable(tx, deps, s);
    if (!here) return "source_unavailable";
    const mine = eq(appWork.appId, s.appId);
    const [fresh] = await freshRows(tx, s, here.collection, 1);
    const waiting = await tx.$count(
      appWork,
      and(mine, eq(appWork.kind, "item"), eq(appWork.state, "queued")),
    );
    if (!fresh && !waiting) return "nothing_new";

    // A night whose reading never happened gives way to this one, which reads the same entries.
    for (const old of await tx
      .select()
      .from(appWork)
      .where(and(mine, eq(appWork.kind, "sort"), inArray(appWork.state, ["queued", "running"])))) {
      await closeLook(tx, deps, old);
      await forgetRows(tx, old.id);
      await change(tx, old, { state: "dropped", lookSessionId: null });
    }
    await tx
      .update(appWork)
      .set({ toldAt: now.toISOString() })
      .where(and(mine, eq(appWork.kind, "sort"), ne(appWork.state, "dropped"), sql`told_at is null`));
    await tx
      .update(appWork)
      .set({ reason: null })
      .where(and(mine, eq(appWork.state, "queued"), eq(appWork.reason, "next_night")));
    const from = run.scheduledFor ? new Date(run.scheduledFor) : now;
    await tx.insert(appWork).values({
      organizationId,
      appId: s.appId,
      userId,
      automationId: a.id,
      runId: run.id,
      projectId: s.projectId,
      kind: "sort",
      state: fresh ? "queued" : "done",
      tellAt: (run.trigger === "manual" ? now : tellTime(a, s, from)).toISOString(),
      createdAt: now.toISOString(),
    });
    await markRunAnswered(tx, { core: deps.core }, run.id);
    await deps.core.jobs.sendInTx(tx, "app_review.advance", { organizationId, userId, appId: s.appId });
    return null;
  };
}

// ---------------------------------------------------------------- what the person decided

/** A press that failed for a reason that passes is offered again; one that cannot is over. */
const OVER = new Set([
  "bot_deleted",
  "proposal_gone",
  "project_not_found",
  "project_archived",
  "not_allowed",
]);

export async function followDecisions(tx: Tx, deps: ReviewDeps, appId: string) {
  const rows = await tx
    .select({ w: appWork, q: approvalRequests, p: workZoneProposals.workSessionId, s: workSessions })
    .from(appWork)
    .leftJoin(approvalRequests, eq(approvalRequests.id, appWork.approvalId))
    .leftJoin(workZoneProposals, eq(workZoneProposals.id, approvalRequests.resourceId))
    .leftJoin(workSessions, eq(workSessions.id, appWork.sessionId))
    .where(
      and(
        eq(appWork.appId, appId),
        eq(appWork.kind, "item"),
        inArray(appWork.state, ["told", "started", "done"]),
      ),
    );
  const open = await openApp(tx, appId).catch(() => null);
  const say = async (w: Work, state: AppWorkState | null, sessionId?: string | null) => {
    const [row] = await rowsOf(tx, w.id);
    const collection = open?.collections.find((c) => c.key === row?.collection) ?? null;
    await markRows(tx, deps.apps, collection, w, state, sessionId);
  };
  for (const { w, q, p, s } of rows) {
    if (w.state !== "told") {
      if (!s) {
        if (w.state === "done") continue;
        await change(tx, w, { state: "dropped", reason: "session_gone" });
        await say(w, null);
        continue;
      }
      const over = s.settledAt !== null || s.status === "archived";
      if (over === (w.state === "done")) continue;
      await change(tx, w, { state: over ? "done" : "started" });
      await say(w, over ? "done" : "in_progress", s.id);
      continue;
    }
    if (q?.status === "applied" && p) {
      await change(tx, w, { state: "started", sessionId: p });
      await say(w, "in_progress", p);
    } else if (q?.status === "denied") {
      await change(tx, w, { state: "discarded" });
      await say(w, "discarded");
    } else if (q?.status === "failed" && !OVER.has(q.resultCode ?? "")) {
      await change(tx, w, { state: "ready", approvalId: null, reason: q.resultCode ?? "failed" });
      await say(w, "investigated");
    } else if (q?.status !== "approved" && (q?.status !== "pending" || new Date(q.expiresAt) <= new Date())) {
      await change(tx, w, { state: "dropped", reason: q?.resultCode ?? "expired" });
      await say(w, null);
    }
  }
}

// ---------------------------------------------------------------- the review itself

/** The automation these works belong to while its person may have it; `paused` waits and `ended` gives up. */
export async function liveReview(
  tx: Tx,
  deps: ReviewDeps,
  appId: string,
): Promise<Live | "paused" | "ended"> {
  const { userId } = tenantOf(tx);
  const [a] = await tx
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.runAsUserId, userId!),
        isNotNull(automations.appReview),
        sql`${automations.appReview}->>'appId'=${appId}`,
        sql`${automations.endedAt} is null`,
      ),
    )
    .limit(1);
  if (!a?.appReview) return "ended";
  const here = await reachable(tx, deps, a.appReview);
  if (!here) return "ended";
  if (a.status !== "active" || !(await decideRunAuthority(tx, deps.perms, a)).ok) return "paused";
  return { a, s: a.appReview, ...here };
}

/** Nothing more will come of what was not told. */
export async function giveUp(tx: Tx, deps: ReviewDeps, appId: string) {
  for (const w of await tx
    .select()
    .from(appWork)
    .where(and(eq(appWork.appId, appId), inArray(appWork.state, ["queued", "running", "ready"])))) {
    await closeLook(tx, deps, w);
    await forgetRows(tx, w.id);
    await change(tx, w, { state: "dropped", reason: "ended", lookSessionId: null });
  }
}

/** Reads what the running session answered, if it did. */
export async function readAnswer(tx: Tx, deps: ReviewDeps, live: Live, now: Date): Promise<void> {
  const [w] = await tx
    .select()
    .from(appWork)
    .where(and(eq(appWork.appId, live.s.appId), eq(appWork.state, "running")));
  if (!w) return;
  const out = w.lookSessionId
    ? await deps.sessions.outcome(tx, w.lookSessionId)
    : ({ state: "failed" } as const);
  if (out.state === "working" || out.state === "offline") {
    const late =
      now.getTime() - new Date(w.lookedAt ?? w.updatedAt).getTime() > APP_REVIEW_LIMITS.lookMinutes * MINUTE;
    if (!late) return;
  }
  await closeLook(tx, deps, w);
  if (out.state === "answered") {
    const answer = answerJson(out.text);
    if (w.kind === "sort") {
      const sorted = SortAnswer.safeParse(answer);
      if (sorted.success) return groupRows(tx, deps, live, w, sorted.data);
    } else {
      const found = LookAnswer.safeParse(answer);
      if (found.success) return keepFinding(tx, deps, live, w, found.data);
    }
  }
  // A computer that went to sleep is not a failed try.
  const attempts = out.state === "offline" ? Math.max(0, w.attempts - 1) : w.attempts;
  if (w.kind === "sort") await forgetRows(tx, w.id);
  if (attempts < APP_REVIEW_LIMITS.attempts) {
    await change(tx, w, {
      state: "queued",
      attempts,
      lookSessionId: null,
      reason: out.state === "offline" ? "device_offline" : null,
    });
    return;
  }
  await change(tx, w, {
    state: w.kind === "sort" ? "done" : "dropped",
    reason: "failed",
    lookSessionId: null,
  });
  if (w.kind === "item") await markRows(tx, deps.apps, live.collection, w, null);
}

async function groupRows(tx: Tx, deps: ReviewDeps, live: Live, night: Work, answer: SortAnswer) {
  const rows = new Map((await rowsOf(tx, night.id)).map((r) => [labelOf(r.id), r.id]));
  const take = (labels: readonly string[]) =>
    [...new Set(labels)].flatMap((l) => {
      const id = rows.get(l);
      rows.delete(l);
      return id ? [id] : [];
    });
  for (const { work, rows: labels } of answer.same) {
    const under = (await openWorks(tx, live.s.appId)).find((w) => labelOf(w.id) === work);
    const ids = under ? take(labels) : [];
    if (!under || !ids.length) continue;
    await moveRows(tx, under, ids);
    await markRows(tx, deps.apps, live.collection, under, SAID[under.state] ?? null, under.sessionId);
  }
  for (const item of answer.items) {
    const ids = take(item.rows);
    if (!ids.length) continue;
    const [made] = await tx
      .insert(appWork)
      .values({
        organizationId: night.organizationId,
        appId: night.appId,
        userId: night.userId,
        automationId: night.automationId,
        projectId: live.s.projectId,
        kind: "item",
        title: item.title,
        brief: item.brief,
        priority: item.priority,
      })
      .returning();
    await moveRows(tx, made!, ids);
  }
  await change(tx, night, { state: "done", lookSessionId: null, reason: null });
}

const SAID: Partial<Record<Work["state"], AppWorkState>> = {
  running: "investigating",
  ready: "investigated",
  told: "waiting",
  started: "in_progress",
};

const openWorks = (tx: Tx, appId: string) =>
  tx
    .select()
    .from(appWork)
    .where(and(eq(appWork.appId, appId), eq(appWork.kind, "item"), inArray(appWork.state, [...OPEN])))
    .orderBy(asc(appWork.createdAt));

async function keepFinding(tx: Tx, deps: ReviewDeps, live: Live, w: Work, answer: LookAnswer) {
  if (!answer.worth) {
    await change(tx, w, { state: "dropped", reason: "not_worth", brief: answer.why, lookSessionId: null });
    return markRows(tx, deps.apps, live.collection, w, null);
  }
  const { title, cause, plan, files, risk, prompt } = answer;
  const rows = (await rowsOf(tx, w.id)).length;
  await change(tx, w, {
    state: "ready",
    reason: null,
    title,
    finding: {
      cause,
      plan,
      files,
      risk,
      app: { id: w.appId, name: live.open.app.name },
      rows: Math.max(rows, 1),
    },
    prompt: prompt.slice(0, WORK_ZONE_PROPOSAL_LIMITS.promptChars),
    lookSessionId: null,
  });
  await markRows(tx, deps.apps, live.collection, w, "investigated");
}

/** Whether a queued work may try now. The same rule as `app.due_app_work`. */
const mayTry = (w: Work, now: Date) =>
  w.reason === null ||
  w.reason === "device_offline" ||
  (w.reason !== "next_night" && now.getTime() - new Date(w.updatedAt).getTime() > 15 * MINUTE);

/** Starts the next session, if one may start. Says whether the review is still busy. */
export async function startNext(
  tx: Tx,
  deps: ReviewDeps,
  live: Live,
  night: Work,
  now: Date,
): Promise<boolean> {
  const { a, s, open, collection, project } = live;
  const mine = eq(appWork.appId, s.appId);
  if (await tx.$count(appWork, and(mine, eq(appWork.state, "running")))) return true;
  if (!project.device.online) return false;
  // However much people write, a night costs the person's plan no more than they chose.
  const spent = await tx.$count(
    appWork,
    and(mine, eq(appWork.kind, "item"), isNotNull(appWork.lookedAt), gte(appWork.lookedAt, night.createdAt)),
  );
  const queued = await tx
    .select()
    .from(appWork)
    .where(and(mine, eq(appWork.state, "queued")))
    .orderBy(desc(appWork.kind), asc(appWork.priority), asc(appWork.createdAt), asc(appWork.id));
  for (const w of queued) {
    if (!mayTry(w, now)) continue;
    if (w.kind === "item" && !w.lookedAt && spent >= s.perNight) {
      await change(tx, w, { reason: "next_night" });
      continue;
    }
    let prompt: string;
    let title: string;
    if (w.kind === "sort") {
      const entries: string[] = [];
      let size = 0;
      const taken = [];
      for (const row of await freshRows(tx, s, collection, APP_REVIEW_LIMITS.rows)) {
        const entry = entryOf(collection, row);
        size += entry.length;
        if (size > APP_REVIEW_LIMITS.textChars) break;
        entries.push(entry);
        taken.push(row);
      }
      if (!taken.length) {
        await change(tx, w, { state: "done", reason: null });
        continue;
      }
      await takeRows(tx, w, collection, taken);
      title = `Review of ${open.app.name}`;
      prompt = sortPrompt({
        app: open.app.name,
        collection: collection.label,
        instructions: a.instructions,
        entries,
        works: (await openWorks(tx, s.appId)).map((o) => ({ label: labelOf(o.id), title: o.title })),
      });
    } else {
      const rows = await rowsOf(tx, w.id);
      if (!rows.length) {
        await change(tx, w, { state: "dropped", reason: "rows_gone" });
        continue;
      }
      title = `Looking into: ${w.title}`.slice(0, 200);
      prompt = lookPrompt({
        app: open.app.name,
        instructions: a.instructions,
        title: w.title,
        brief: w.brief,
        entries: rows.slice(0, 20).map((r) => entryOf(collection, r)),
      });
    }
    const started = await deps.sessions.start(tx, {
      agentId: a.agentId,
      projectId: s.projectId,
      title,
      prompt,
    });
    if (!started.ok) {
      if (w.kind === "sort") await forgetRows(tx, w.id);
      await change(tx, w, { reason: started.code });
      // The next one would meet the same trouble.
      return false;
    }
    await change(tx, w, {
      state: "running",
      attempts: w.attempts + 1,
      reason: null,
      lookSessionId: started.sessionId,
      lookedAt: now.toISOString(),
    });
    if (w.kind === "item") await markRows(tx, deps.apps, collection, w, "investigating");
    return true;
  }
  return false;
}
