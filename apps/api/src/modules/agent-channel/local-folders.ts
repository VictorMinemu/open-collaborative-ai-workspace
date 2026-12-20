import {
  AgentChannelFolderGrant,
  AgentChannelLocalFolder,
  AgentChannelLocalFolderResult,
  BUILTIN_TOOLS,
  type FolderCallResult,
  FolderWrite,
  localFolderFlags,
} from "@ocw/contracts";
import { agentTurns, approvalRequests, localFolders, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { App } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import {
  availableRoots,
  type FolderServices,
  folderProposal,
  receiveFolderOperation,
  startFolderOperation,
  waitForFolderOperation,
} from "../local-folders";
import { approvedFolderAction } from "../tool-approval";
import { type CellPrincipal, cellOf } from "./auth";
import { auditUnknownTurn, claimToolCall, finishToolCall, taintReturnTurns } from "./claim";
import { folderTurn } from "./folder-turn";
import { turnHumanOf } from "./sandbox";
import { approvalVerdict, type ToolApprovalGate, turnAtCap } from "./tool-calls";

const tool = BUILTIN_TOOLS.localFolder;
const denied = { kind: "refused", code: "denied" } as const;
type Queued = NonNullable<Awaited<ReturnType<typeof startFolderOperation>>>;
type Started = { kind: "dispatched"; pending: Queued; callId: string } | AgentChannelLocalFolderResult;
const stopped = () => conflict("This turn was stopped.", "turn_stopped");
async function stopCheck(tx: Tx, eventId: string) {
  const [row] = await tx
    .select({ stoppedAt: agentTurns.stoppedAt })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .for("update");
  if (row?.stoppedAt) throw stopped();
}

async function begin(
  tx: Tx,
  s: FolderServices,
  gate: ToolApprovalGate,
  cell: CellPrincipal,
  ownerId: string,
  input: AgentChannelLocalFolder,
): Promise<Started> {
  const { call, agentId, eventId, toolCallId } = input;
  const { core } = s;
  const write = call.op === "write";
  await stopCheck(tx, eventId);
  const turn = await folderTurn(tx, core, { eventId, agentId, ownerId, kind: write ? "write" : "read" });
  if (!turn) {
    await auditUnknownTurn(tx, core, { cell, tool, reason: "not_in_turn", metadata: { eventId } });
    return denied;
  }
  const flags = localFolderFlags(call);
  const root =
    "folderId" in call
      ? (
          await tx
            .select({ revision: localFolders.revision })
            .from(localFolders)
            .where(
              and(
                eq(localFolders.id, call.folderId),
                eq(localFolders.ownerUserId, ownerId),
                isNull(localFolders.revokedAt),
              ),
            )
            .for("update")
        )[0]
      : null;
  let reason: string | null = "folderId" in call && !root ? "denied" : null;
  if (!reason && (await turnAtCap(tx, eventId, false))) reason = "cap_reached";
  const proposal = !reason && write ? await folderProposal(tx, s, turn, call) : null;
  if (write && !proposal) reason ??= "denied";
  const approved = proposal ? await approvedFolderAction(tx, turn) : null;
  const prepared = proposal
    ? await gate.prepareApprovalForCall(tx, {
        turn: { agentId, eventId },
        tool,
        args: proposal,
        floor: "always",
        toolCallId,
        source: { kind: "builtin", id: null, target: null },
      })
    : undefined;
  const verdict = approvalVerdict(prepared?.outcome ?? { kind: "none" });
  reason ??= verdict.reason;
  if (write && !verdict.grantApprovalId) reason ??= "denied";
  // Consumption and dispatch share the same transaction. Only the platform's
  // approved card turn may claim this exact action, never the original retry.
  if (verdict.grantApprovalId && !approved)
    throw forbidden("This approval does not belong to this turn.", "approval_used");
  const claimed = await claimToolCall(tx, core, {
    cell,
    turn,
    tool,
    // A write has not disclosed any device output at this point. Taint its turn
    // in the receipt transaction, after the final clean-turn authorization.
    flags: write ? { ...flags, untrustedOutput: false } : flags,
    web: false,
    sourceKind: "builtin",
    sourceId: null,
    target: null,
    reason,
    grantApprovalId: verdict.grantApprovalId,
    prepared,
    metadata: { eventId, ...verdict.metadata },
  });
  if (!claimed.allowed) return verdict.approval ? { kind: "approval", approval: verdict.approval } : denied;
  const callId = claimed.callId;
  if (!("folderId" in call)) {
    const folders = await availableRoots(tx, s, agentId);
    const live = await folderTurn(tx, core, { eventId, agentId, ownerId, kind: "read" });
    await finishToolCall(tx, core, {
      cell,
      callId,
      status: live ? "ok" : "blocked",
      durationMs: 0,
      metadata: { eventId },
    });
    return live ? { kind: "roots", folders } : denied;
  }
  const [review] = verdict.grantApprovalId
    ? await tx
        .select({ approvalId: approvalRequests.id, actionHash: approvalRequests.actionHash })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, verdict.grantApprovalId))
    : [];
  const pending = root
    ? await startFolderOperation(tx, s, {
        call,
        revision: root.revision,
        eventId,
        agentId,
        kind: write ? "write" : "read",
        ...(review ? { review } : {}),
      })
    : null;
  if (!pending) {
    if (write) throw forbidden("The approval is no longer available.", "policy_changed");
    await finishToolCall(tx, core, { cell, callId, status: "blocked", durationMs: 0, metadata: { eventId } });
    return denied;
  }
  return { kind: "dispatched", pending, callId };
}

export function registerLocalFolderRoutes(app: App, s: FolderServices, gate: ToolApprovalGate) {
  const { core } = s;
  const config = { authz: "cell" as const };
  const schema = { tags: ["agent-channel"], security: [{ cellToken: [] as string[] }] };
  app.post(
    "/local-folders",
    {
      config,
      schema: { ...schema, body: AgentChannelLocalFolder, response: { 200: AgentChannelLocalFolderResult } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const cell = cellOf(req);
      const { eventId, agentId } = req.body;
      const ownerId = await turnHumanOf(core, cell, { eventId, agentId, tool });
      const ctx = { organizationId: cell.organizationId, userId: ownerId };
      const started = Date.now();
      const dispatch = await core.db.withTenant(ctx, (tx) => begin(tx, s, gate, cell, ownerId, req.body));
      if (dispatch.kind !== "dispatched") return dispatch;
      const { pending, callId } = dispatch;
      await waitForFolderOperation(s, pending);
      return core.db.withTenant(ctx, async (tx) => {
        const output = await receiveFolderOperation(tx, s, pending);
        const result: FolderCallResult = output && "kind" in output ? output : denied;
        if (pending.kind === "write" && output) {
          await tx.update(agentTurns).set({ tainted: true }).where(eq(agentTurns.eventId, eventId));
          await taintReturnTurns(tx, eventId);
        }
        await finishToolCall(tx, core, {
          cell,
          callId,
          status: result.kind === "refused" ? "blocked" : "ok",
          durationMs: Date.now() - started,
          metadata: { eventId },
        });
        return result;
      });
    },
  );
  app.post(
    "/local-folders/approved",
    { config, schema: { ...schema, body: AgentChannelFolderGrant, response: { 200: FolderWrite } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const cell = cellOf(req);
      const { eventId, agentId } = req.body;
      const ownerId = await turnHumanOf(core, cell, { eventId, agentId, tool });
      const call = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: ownerId },
        async (tx) => {
          await stopCheck(tx, eventId);
          const turn = await folderTurn(tx, core, { agentId, eventId, ownerId, kind: "write" });
          const approved = turn && (await approvedFolderAction(tx, turn));
          if (!turn || !approved || !(await folderProposal(tx, s, turn, approved.call))) return null;
          return approved.call;
        },
      );
      if (!call) throw notFound();
      return call;
    },
  );
}
