import { type AgentCardResearch, MessageResearch, type TurnResearch } from "@ocw/contracts";
import {
  researchNotes as notes,
  researchSubquestions as questions,
  researchRuns as runs,
  webSources as sources,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BotTaskRow } from "./tasks";

export async function researchRun(tx: Tx, taskId: string, lock = false) {
  const query = tx
    .select()
    .from(runs)
    .where(and(eq(runs.organizationId, tenantOf(tx).organizationId), eq(runs.taskId, taskId)));
  const [run] = await (lock ? query.for("update") : query);
  if (!run) throw new Error("Missing research state");
  return run;
}

export async function researchPlan(tx: Tx, taskId: string) {
  return tx
    .select()
    .from(questions)
    .where(and(eq(questions.organizationId, tenantOf(tx).organizationId), eq(questions.taskId, taskId)))
    .orderBy(questions.ord);
}

/** Only the current, scheduled control turn gets the source ids. No notes, page text or links. */
export async function turnResearchOf(tx: Tx, task: BotTaskRow): Promise<TurnResearch> {
  const run = await researchRun(tx, task.id);
  const plan = await researchPlan(tx, task.id);
  const rows = await tx
    .select({ n: sources.n, title: sources.title, host: sources.host })
    .from(sources)
    .where(
      and(
        eq(sources.organizationId, tenantOf(tx).organizationId),
        eq(sources.scopeKind, "task"),
        eq(sources.scopeKey, task.id),
      ),
    )
    .orderBy(sources.n)
    .limit(240);
  return {
    phase: run.phase,
    subQuestions: plan.map(({ ord, text, state }) => ({ ord, text, state })),
    used: { searches: run.searchesUsed, reads: run.readsUsed },
    limits: { turns: run.maxTurns, minutes: run.maxMinutes, searches: run.maxSearches, reads: run.maxReads },
    sources: rows.map(({ n, title, host }) => ({ sourceId: `S${n}`, title, host })),
  };
}

/** Resolve only platform card ids passed in from an authorized message read. Batch all runs, plans and note counts. */
export async function researchCardViews(tx: Tx, tasks: BotTaskRow[], name: (id: string) => string) {
  const selected = tasks.filter((t) => t.kind === "research");
  const views = new Map<string, AgentCardResearch>();
  if (!selected.length) return views;
  const ids = selected.map((t) => t.id);
  const org = tenantOf(tx).organizationId;
  const rows = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.organizationId, org), inArray(runs.taskId, ids)));
  const plans = await tx
    .select({
      task: questions.taskId,
      id: questions.id,
      text: questions.text,
      state: questions.state,
      sources: sql<number>`count(distinct ${notes.webSourceId})::int`,
    })
    .from(questions)
    .leftJoin(
      notes,
      and(
        eq(notes.organizationId, org),
        eq(notes.taskId, questions.taskId),
        eq(notes.subQuestionId, questions.id),
        eq(notes.verified, true),
      ),
    )
    .where(and(eq(questions.organizationId, org), inArray(questions.taskId, ids)))
    .groupBy(questions.id)
    .orderBy(questions.ord);
  const grouped = Map.groupBy(plans, (q) => q.task);
  const actor = (id: string) => ({ id, name: name(id).slice(0, 200) });
  const byId = new Map(selected.map((task) => [task.id, task]));
  for (const run of rows) {
    const t = byId.get(run.taskId);
    if (!t) continue;
    const minutes = Math.max(
      0,
      Math.floor(((t.finishedAt ? Date.parse(t.finishedAt) : Date.now()) - Date.parse(t.startedAt)) / 60_000),
    );
    const parsed = MessageResearch.safeParse(run.reportMeta);
    const meta = parsed.success ? parsed.data : null;
    views.set(t.id, {
      question: run.question,
      phase: run.phase,
      depth: run.depth,
      askedBy: actor(t.requesterUserId),
      plan: (grouped.get(t.id) ?? []).map(({ id, text, state, sources }) => ({ id, text, state, sources })),
      budgets: {
        turns: { used: t.turnsUsed, limit: run.maxTurns },
        minutes: { used: Math.min(minutes, run.maxMinutes), limit: run.maxMinutes },
        searches: { used: run.searchesUsed, limit: run.maxSearches },
        reads: { used: run.readsUsed, limit: run.maxReads },
      },
      ...(run.endReason ? { endReason: run.endReason } : {}),
      ...(run.stoppedBy ? { stoppedBy: actor(run.stoppedBy) } : {}),
      ...(run.reportMessageId ? { reportMessageId: run.reportMessageId } : {}),
      ...(meta ? { counts: { sources: meta.sources.length, unresolved: meta.counts.unresolved } } : {}),
    });
  }
  return views;
}
