import { setTimeout as delay } from "node:timers/promises";
import {
  FOLDER_LIMITS,
  type FolderCallResult,
  FolderOperationResult,
  FolderReviewRequest,
  FolderWriteReview,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  approvalRequests,
  localFolderGrants,
  localFolderOperations,
  localFolders,
  type Tx,
  tenantOf,
  toolCallApprovals,
} from "@ocw/db";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { type App, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { storedFolderAction } from "../tool-approval";
import { recordReviewedFolder } from "./approval";
import { authorizeFolderCall, queueFolderCall, Stored } from "./commands";
import { decideFolder, type FolderServices } from "./grants";

type Roots = Extract<FolderCallResult, { kind: "roots" }>["folders"];
/** No aliases reach turn assembly. The cell sees the names only after its
 * discovery call has claimed a normal slot and tainted the turn. */
export async function availableRoots(
  tx: Tx,
  s: FolderServices,
  agentId: string,
  limit: number = FOLDER_LIMITS.list,
) {
  const ownerId = tenantOf(tx).userId;
  const roots: Roots = [];
  if (!ownerId) return roots;
  const rows = await tx
    .select({
      folderId: localFolders.id,
      alias: localFolders.alias,
      revision: localFolders.revision,
      deviceId: localFolders.deviceId,
      rights: localFolderGrants.rights,
    })
    .from(localFolderGrants)
    .innerJoin(localFolders, eq(localFolders.id, localFolderGrants.folderId))
    .where(
      and(
        eq(localFolderGrants.ownerUserId, ownerId),
        eq(localFolderGrants.agentId, agentId),
        isNull(localFolders.revokedAt),
        eq(localFolders.revision, localFolders.confirmedRevision),
      ),
    )
    .orderBy(asc(localFolders.id))
    .limit(128);
  for (const row of rows) {
    const link = s.hub.folderConnection(row.deviceId);
    if (!link?.capabilities.source || !link.confirmed(row.folderId, row.revision)) continue;
    const rights = row.rights.filter((r) => r !== "write" || link.capabilities.source?.write);
    const right = rights[0];
    if (
      !right ||
      !(await decideFolder(tx, s.permissions, { ...row, ownerId, agentId, action: "use", right })) ||
      !link.current()
    )
      continue;
    roots.push({ folderId: row.folderId, alias: row.alias, rights });
    if (roots.length >= limit) break;
  }
  return roots;
}

export async function startFolderOperation(
  tx: Tx,
  s: FolderServices,
  p: Parameters<typeof queueFolderCall>[2],
) {
  const operationId = await queueFolderCall(tx, s, p);
  if (!operationId) return null;
  const [op] = await tx
    .select({ body: localFolderOperations.body })
    .from(localFolderOperations)
    .where(eq(localFolderOperations.id, operationId));
  return { ...Stored.parse(op?.body), kind: p.kind };
}
type Pending = NonNullable<Awaited<ReturnType<typeof startFolderOperation>>>;
const operation = localFolderOperations;

async function terminate(tx: Tx, id: string) {
  await tx
    .update(operation)
    .set({ state: "cancelled", body: null, result: null, completedAt: sql`now()` })
    .where(
      and(
        eq(operation.id, id),
        or(
          inArray(operation.state, ["queued", "claimed"]),
          and(eq(operation.state, "finished"), ne(operation.kind, "write")),
        ),
      ),
    );
}
export async function stopFolderOperations(tx: Tx, s: FolderServices, eventId: string) {
  // The caller already holds the turn lock. Keep issued write permits and
  // published receipts intact so a disconnected device can report the outcome.
  await tx
    .update(operation)
    .set({ state: "cancelled", body: null, result: null, completedAt: sql`now()` })
    .where(
      and(
        eq(operation.eventId, eventId),
        or(
          inArray(operation.state, ["queued", "claimed"]),
          and(eq(operation.state, "finished"), ne(operation.kind, "write")),
        ),
      ),
    );
  const ids = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.eventId, eventId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.tool, "ocw_local_folder"),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (ids.length) await s.approvals.closeGone(tx, { ids: ids.map((i) => i.id) });
}
/** A separate tenant transaction for each observation. Never wait for the
 * device with an open transaction or transfer a private response over Redis. */
export async function waitForFolderOperation(s: FolderServices, p: Pending) {
  const { claim: c, linkId } = p;
  const ctx = { organizationId: c.organizationId, userId: c.ownerId };
  const until = Date.parse(c.expiresAt);
  let interval = 25;
  while (Date.now() < until && s.hub.folderConnection(c.deviceId)?.id === linkId) {
    const state = await s.core.db.withTenant(ctx, async (tx) => {
      const [row] = await tx
        .select({ state: operation.state })
        .from(operation)
        .where(eq(operation.id, c.operationId));
      return row?.state;
    });
    if (state === "finished") return;
    if (!state || state === "cancelled") break;
    await delay(interval);
    interval = Math.min(250, interval * 2);
  }
  await s.core.db.withTenant(ctx, (tx) => terminate(tx, c.operationId));
}
export async function receiveFolderOperation(tx: Tx, s: FolderServices, p: Pending) {
  const { claim: c, kind, linkId } = p;
  if (!(await authorizeFolderCall(tx, s, c, kind, linkId))) {
    await terminate(tx, c.operationId);
    return null;
  }
  const [row] = await tx
    .select({ result: operation.result })
    .from(operation)
    .where(
      and(
        eq(operation.id, c.operationId),
        eq(operation.actionHash, c.actionHash),
        eq(operation.state, "finished"),
        gt(operation.expiresAt, sql`now()`),
      ),
    )
    .for("update");
  const result = FolderOperationResult.safeParse(row?.result);
  if (!result.success) return null;
  if (kind === "read")
    await tx.update(operation).set({ result: null }).where(eq(operation.id, c.operationId));
  return result.data;
}

export function registerFolderReview(app: App, s: FolderServices) {
  app.post(
    "/local-folders/review",
    {
      config: { authz: "user" },
      preHandler: [s.core.identity.requireUser, s.permissions.requirePermission("device.read")],
      schema: { body: FolderReviewRequest, response: { 200: FolderWriteReview } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const ctx = tenant(req);
      const { approvalId, actionHash } = req.body;
      const queued = await s.core.db.withTenant(ctx, async (tx) => {
        const [record] = await tx
          .select({ tool: toolCallApprovals })
          .from(approvalRequests)
          .innerJoin(toolCallApprovals, eq(approvalRequests.resourceId, toolCallApprovals.id))
          .where(
            and(
              eq(approvalRequests.id, approvalId),
              eq(approvalRequests.kind, TOOL_CALL_KIND),
              eq(approvalRequests.status, "pending"),
              eq(approvalRequests.requestedForUserId, ctx.userId!),
              eq(approvalRequests.actionHash, actionHash),
              eq(toolCallApprovals.actionHash, actionHash),
              gt(approvalRequests.expiresAt, sql`now()`),
            ),
          );
        const action = record && storedFolderAction(record.tool);
        if (!action || action.requesterId !== ctx.userId) return null;
        const pending = await startFolderOperation(tx, s, {
          kind: "review",
          call: action.call,
          agentId: action.agentId,
          eventId: action.eventId,
          revision: action.revision,
          review: { approvalId, actionHash },
        });
        return pending ? { pending, action } : null;
      });
      if (!queued) throw notFound();
      const { pending, action } = queued;
      await waitForFolderOperation(s, pending);
      const body = await s.core.db.withTenant(ctx, async (tx) => {
        const result = await receiveFolderOperation(tx, s, pending);
        if (result && !("kind" in result) && (await recordReviewedFolder(tx, s, action, result)))
          return result;
        await terminate(tx, pending.claim.operationId);
        if (
          result &&
          "kind" in result &&
          result.kind === "refused" &&
          ["changed", "conflict", "missing"].includes(result.code)
        )
          return "changed" as const;
        return null;
      });
      if (body === "changed")
        throw conflict("This file changed. Read it again before proposing an edit.", "folder_changed");
      if (!body) throw notFound();
      return body;
    },
  );
}
