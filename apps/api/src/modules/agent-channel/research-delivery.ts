import { randomUUID } from "node:crypto";
import { type BotTaskOutcome, MessageResearch } from "@ocw/contracts";
import {
  researchNotes as notes,
  researchSubquestions as questions,
  researchRuns as runs,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { linkTurnAttachments, storeServerAttachment } from "../artifact";
import { loadDirectory } from "../chat";
import { AuthzDeniedError } from "../organization";
import { markSourcesCited, researchEvidence } from "../web-research";
import { composePartialReport, type PartialReason } from "./research-partial";
import { type ResearchReport, type ResearchSource, researchSlug } from "./research-report";
import { researchPlan, researchRun } from "./research-view";
import type { BotTaskRow } from "./tasks";

const whereTask = (tx: Tx, id: string) =>
  and(eq(runs.organizationId, tenantOf(tx).organizationId), eq(runs.taskId, id));

export async function reportSources(tx: Tx, taskId: string, includeText: boolean) {
  const records = await researchEvidence(tx, taskId, { includeText });
  return records.map(({ text, archivedAt, ...r }) => ({
    ...r,
    text: text ?? undefined,
    archivedAt: archivedAt ? new Date(archivedAt).toISOString() : undefined,
  })) satisfies ResearchSource[];
}

async function attach(tx: Tx, core: Core, task: BotTaskRow, messageId: string, name: string, body: string) {
  const storage = core.researchStorage;
  if (!storage) return null;
  // A unique server-side batch id keeps pending files of a concurrent bot reply out of this report.
  const scope = { eventId: randomUUID(), conversationId: task.conversationId, uploaderAgentId: task.agentId };
  try {
    return await withSavepoint(
      tx,
      async (sp) => {
        const row = await storeServerAttachment(sp, storage, {
          ...scope,
          name,
          bytes: Buffer.from(body, "utf8"),
        });
        if ((await linkTurnAttachments(sp, { ...scope, messageId })) !== 1)
          throw new Error("Report file did not link");
        return row.id;
      },
      () => true,
    );
  } catch {
    core.log.warn({ taskId: task.id, messageId }, "Research attachment unavailable");
    return null;
  }
}

/** Called with the task locked. Report, reader metadata, source hits and terminal state commit together. */
export async function deliverResearchReport(
  tx: Tx,
  core: Core,
  task: BotTaskRow,
  report: ResearchReport,
  reason?: PartialReason,
  byUserId?: string | null,
) {
  const run = await researchRun(tx, task.id, true);
  if (run.reportMessageId || run.endReason) return;
  const by = byUserId
    ? {
        id: byUserId,
        name: ((await loadDirectory(tx)).users.get(byUserId)?.displayName ?? "Former member").slice(0, 200),
      }
    : undefined;
  const meta = MessageResearch.parse({
    taskId: task.id,
    depth: run.depth,
    partial: reason ? { reason, by } : null,
    counts: report.counts,
    removedLinks: report.removedLinks,
    sources: report.sources,
  });
  const stopped = reason === "stopped";
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: task.agentId,
    conversationId: task.conversationId,
    threadRootId: task.threadRootId,
    onBehalfOfUserId: task.requesterUserId,
    body: report.body,
    researchReport: true,
    idempotencyKey: `research:${randomUUID()}`,
    origin: { kind: "task", refId: task.id, turnEventId: task.currentEventId },
    async onInserted(sp, messageId) {
      const fileId = await attach(
        sp,
        core,
        task,
        messageId,
        `research-${researchSlug(run.question)}.md`,
        report.body,
      );
      await sp
        .update(runs)
        .set({
          reportMessageId: messageId,
          reportAttachmentId: fileId,
          reportMeta: meta,
          stoppedBy: byUserId ?? null,
          phase: stopped ? "stopped" : reason ? "partial" : "done",
          endReason: reason ?? null,
          updatedAt: sql`now()`,
        })
        .where(and(whereTask(sp, task.id), isNull(runs.reportMessageId)));
    },
  });
  await tx
    .update(questions)
    .set({ state: "unresolved" })
    .where(
      and(
        eq(questions.taskId, task.id),
        eq(questions.organizationId, task.organizationId),
        inArray(questions.state, ["active", "pending"]),
      ),
    );
  await markSourcesCited(tx, { kind: "task", key: task.id }, report.cited);
  await core.audit.record(tx, {
    actorKind: byUserId ? "user" : "agent",
    actorId: byUserId ?? task.agentId,
    agentId: task.agentId,
    userId: task.requesterUserId,
    action: stopped ? "research.stop" : reason ? "research.partial" : "research.finish",
    result: "success",
    resourceType: "bot_task",
    resourceId: task.id,
    metadata: {
      taskId: task.id,
      messageId: posted.messageId,
      turns: task.turnsUsed,
      searches: run.searchesUsed,
      reads: run.readsUsed,
      sources: report.sources.length,
      ...report.counts,
      removedLinks: report.removedLinks,
    },
  });
}

export async function deliverPartial(
  tx: Tx,
  core: Core,
  task: BotTaskRow,
  reason: PartialReason,
  byUserId?: string | null,
) {
  const plan = await researchPlan(tx, task.id);
  const evidence = await reportSources(tx, task.id, false);
  const sources = new Map(evidence.map((source) => [source.id, source.n]));
  const rows = await tx
    .select({
      id: notes.webSourceId,
      subQuestionId: notes.subQuestionId,
      quote: notes.quote,
      finding: notes.finding,
    })
    .from(notes)
    .where(
      and(eq(notes.organizationId, task.organizationId), eq(notes.taskId, task.id), eq(notes.verified, true)),
    )
    .orderBy(notes.createdAt, notes.id);
  const checked = rows.flatMap(({ id, ...note }) => {
    const source = sources.get(id);
    return source ? [{ ...note, source }] : [];
  });
  await deliverResearchReport(
    tx,
    core,
    task,
    composePartialReport(reason, plan, checked, evidence),
    reason,
    byUserId,
  );
}

/** A revoked reader, disabled bot or vanished channel must never be able to block stopping the task. */
export async function closeInterruptedResearch(
  tx: Tx,
  core: Core,
  task: BotTaskRow,
  outcome: BotTaskOutcome,
  byUserId: string | null,
) {
  const reason =
    outcome === "stopped_by_person"
      ? "stopped"
      : outcome === "budget_time"
        ? "minutes"
        : outcome === "budget_turns"
          ? "turns"
          : null;
  if (reason) {
    try {
      await withSavepoint(
        tx,
        (sp) => deliverPartial(sp, core, task, reason, byUserId),
        () => true,
      );
      return;
    } catch (e) {
      if (
        !(e instanceof AuthzDeniedError || (e instanceof HttpError && [403, 404, 410].includes(e.statusCode)))
      )
        throw e;
    }
  }
  await tx
    .update(runs)
    .set({ phase: "failed", endReason: "error", updatedAt: sql`now()` })
    .where(and(whereTask(tx, task.id), isNull(runs.reportMessageId)));
}
