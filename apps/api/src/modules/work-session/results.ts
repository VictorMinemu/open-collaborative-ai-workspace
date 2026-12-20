import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { BOT_FILE_LIMITS, SessionFileReadPayload, sanitizeFilename, workResultPaths } from "@ocw/contracts";
import { attachments, botWorkSessionFiles, deviceCommands, type Tx, tenantOf, workPrompts } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { markTransfer, type TransferRow } from "./bot-files";
import { sessionFacts } from "./facts";
import { loadBotFileLimit } from "./policy";
import type { SessionRow, WorkSessionDeps, WorkSessionService } from "./service";

type Prompt = typeof workPrompts.$inferSelect;

export async function canDeliverResults(tx: Tx, perms: WorkSessionDeps["perms"], s: SessionRow, p: Prompt) {
  if (s.startedByAgentId || p.authorAgentId || s.status === "archived") return false;
  const author = { kind: "user" as const, userId: p.authorUserId };
  const facts = await sessionFacts(tx, p.authorUserId, s);
  return (
    (await perms.decide(tx, author, "attachment.upload")).allowed &&
    (await perms.decide(tx, author, "work_session.read", facts)).allowed &&
    (await perms.decide(tx, author, "work_session.prompt", facts)).allowed
  );
}

// Called under the session lock. A final answer can only name files of its own active human turn.
// Never accept a client-supplied path, a delta, a previous turn's folder or a bot's output.
export async function enqueueResults(
  tx: Tx,
  deps: WorkSessionDeps,
  s: SessionRow,
  text: string,
  ceiling: number,
) {
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        eq(workPrompts.status, "running"),
        isNull(workPrompts.steeredInto),
      ),
    )
    .limit(1);
  if (!p) return;
  const paths = workResultPaths(text, p.id);
  if (!paths.length || !(await canDeliverResults(tx, deps.perms, s, p))) return;
  const prior = await tx
    .select({ payload: deviceCommands.payload })
    .from(botWorkSessionFiles)
    .leftJoin(deviceCommands, eq(deviceCommands.id, botWorkSessionFiles.id))
    .where(and(eq(botWorkSessionFiles.workPromptId, p.id), eq(botWorkSessionFiles.direction, "from_device")));
  const limit = await loadBotFileLimit(tx, null, ceiling);
  for (const path of paths
    .filter((path) => !prior.some((x) => x.payload?.path === path))
    .slice(0, Math.max(0, BOT_FILE_LIMITS.filesPerTurnEachWay - prior.length))) {
    const id = randomUUID();
    await tx.insert(botWorkSessionFiles).values({
      id,
      organizationId: tenantOf(tx).organizationId,
      workSessionId: s.id,
      workPromptId: p.id,
      deviceId: s.deviceId,
      conversationId: s.conversationId,
      direction: "from_device",
      attachmentId: randomUUID(),
      maxBytes: limit.bytes,
      limitSource: limit.source,
      pathLength: path.length,
      expiresAt: sql`now() + ${BOT_FILE_LIMITS.transferMaxMs} * interval '1 millisecond'`,
    });
    await deps.hub.enqueue(tx, {
      id,
      deviceId: s.deviceId,
      workSessionId: s.id,
      kind: "session.file.read",
      payload: SessionFileReadPayload.parse({ path, maxBytes: limit.bytes }),
    });
    await deps.audit.record(tx, {
      action: "work_session.result_requested",
      resourceType: "work_session",
      resourceId: s.id,
      userId: p.authorUserId,
      deviceId: s.deviceId,
      sessionId: s.id,
      metadata: { transferId: id, promptId: p.id, pathLength: path.length },
    });
  }
}

// The device PUT is the receipt. Serialize parallel completions with prompt.updated so the last event
// always includes all delivered files, including when the prompt ended before the bytes arrived.
export async function storeResult(
  tx: Tx,
  svc: WorkSessionService,
  deps: Pick<WorkSessionDeps, "audit" | "perms">,
  row: TransferRow,
  path: string,
  stored: { sizeBytes: number; sha256: string; contentType: string },
  ceiling: number,
) {
  if (!row.workPromptId) return false;
  const s = await svc.lock(tx, row.workSessionId);
  const [p] = await tx
    .select()
    .from(workPrompts)
    .where(and(eq(workPrompts.id, row.workPromptId), eq(workPrompts.workSessionId, row.workSessionId)));
  if (
    !s ||
    !p ||
    s.conversationId !== row.conversationId ||
    s.deviceId !== row.deviceId ||
    !(await canDeliverResults(tx, deps.perms, s, p)) ||
    stored.sizeBytes > (await loadBotFileLimit(tx, null, ceiling)).bytes
  ) {
    await markTransfer(
      tx,
      row.id,
      { status: "failed", failure: "transfer_failed", completedAt: new Date().toISOString() },
      { from: ["streaming"] },
    );
    return false;
  }
  if (
    !(await markTransfer(
      tx,
      row.id,
      {
        status: "done",
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        completedAt: new Date().toISOString(),
      },
      { from: ["streaming"] },
    ))
  )
    return false;
  await tx.insert(attachments).values({
    id: row.attachmentId,
    organizationId: row.organizationId,
    conversationId: s.conversationId,
    uploaderId: p.authorUserId,
    workPromptId: p.id,
    workResult: true,
    status: "ready",
    filename: sanitizeFilename(posix.basename(path)),
    declaredType: stored.contentType,
    contentType: stored.contentType,
    sizeBytes: stored.sizeBytes,
    sha256: stored.sha256,
  });
  await deps.audit.record(tx, {
    action: "work_session.result_delivered",
    resourceType: "work_session",
    resourceId: s.id,
    userId: p.authorUserId,
    deviceId: s.deviceId,
    sessionId: s.id,
    metadata: {
      transferId: row.id,
      promptId: p.id,
      attachmentId: row.attachmentId,
      bytes: stored.sizeBytes,
      sha256: stored.sha256,
    },
  });
  await svc.emitPrompt(tx, p);
  return true;
}
