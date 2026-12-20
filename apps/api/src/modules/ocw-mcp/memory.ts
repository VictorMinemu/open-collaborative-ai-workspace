import { isSafeWorkspaceText, type OcwMcpArgs } from "@ocw/contracts";
import { approvalRequests, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import {
  type CreateMemoryProposalInput,
  type MemoryService,
  mcpNoteSource,
  type ProposalPrescan,
} from "../memory";
import { mcpExcerpt, searchForMcp } from "../search";
import { mcpPage } from "./cursor";
import { type McpHandler, type McpPrincipal, permitsTarget, refuseMcp } from "./dispatch";
import { claimInvocation } from "./receipts";

type Operation = OcwMcpArgs<"memory">;
type Proposal = Extract<Operation, { op: "propose" }>;
async function resolve(memory: MemoryService, tx: Tx, p: McpPrincipal, input: Operation) {
  if (!permitsTarget(p, "scope", input.scopeId)) refuseMcp();
  const found = await memory.memoryForMember(
    tx,
    p.readers,
    input.scopeId,
    input.op === "search" ? undefined : input.noteId,
  );
  if (!found) refuseMcp();
  if (input.op !== "search") {
    if (!found.note) refuseMcp();
    if (found.note.version !== input.revision) refuseMcp("conflict");
  }
  return found;
}

async function proposal(
  memory: MemoryService,
  tx: Tx,
  p: McpPrincipal,
  input: Proposal,
): Promise<CreateMemoryProposalInput> {
  const { note, personal } = await resolve(memory, tx, p, input);
  if (
    !note ||
    personal ||
    note.outsideContent ||
    !isSafeWorkspaceText(note.content) ||
    (p.source.kind === "device" && p.source.agentId)
  )
    refuseMcp();
  const review =
    p.source.kind === "device"
      ? { kind: "device" as const, workSessionId: p.source.workSessionId, deviceId: p.source.deviceId }
      : p.source;
  return {
    origin: { kind: "system", source: "workspace_mcp", requestedForUserId: p.userId, tainted: true, review },
    scope: input.scopeId,
    path: note.path,
    op: input.change,
    content: input.body,
    baseVersion: input.revision,
  };
}
export function createMcpMemory(memory: MemoryService): McpHandler {
  const run =
    (scan?: ProposalPrescan): McpHandler =>
    async (ctx, call) => {
      if (call.name !== "memory") refuseMcp();
      const { tx, principal: p } = ctx,
        input = call.arguments;
      if (input.op === "search") {
        await resolve(memory, tx, p, input);
        const page = mcpPage(ctx, "memory", input),
          offset = page.position ?? 0;
        const result = await searchForMcp(
          tx,
          ctx.core,
          memory,
          { ...p, resources: [{ kind: "scope", id: input.scopeId }] },
          { query: input.query, kind: "memory" },
          page.limit,
          offset,
        );
        const items = result.hits.flatMap((hit) => {
          const excerpt = mcpExcerpt(hit.snippet);
          return hit.scopeId === input.scopeId && excerpt
            ? [{ scopeId: input.scopeId, noteId: hit.id, revision: hit.sourceVersion, excerpt }]
            : [];
        });
        return {
          response: {
            status: "ok",
            name: "memory",
            result: {
              op: "search",
              items,
              cursor: result.nextCursor ? page.next(offset + page.limit) : null,
            },
          },
          sources: items.map((r) => mcpNoteSource(r.scopeId, r.noteId, r.revision)),
        };
      }
      const source = mcpNoteSource(input.scopeId, input.noteId, input.revision);
      if (input.op === "read") {
        const { note } = await resolve(memory, tx, p, input);
        if (!note || !isSafeWorkspaceText(note.content) || !note.content.trim()) refuseMcp();
        return {
          response: { status: "ok", name: "memory", result: { ...input, body: note.content } },
          sources: [source],
        };
      }
      const receipt = await claimInvocation(ctx, call, input.requestId);
      const change = await proposal(memory, tx, p, input);
      let approvalId = receipt.prior;
      if (approvalId) {
        const [existing] = await tx
          .select({ id: approvalRequests.id })
          .from(approvalRequests)
          .where(
            and(
              eq(approvalRequests.id, approvalId),
              eq(approvalRequests.requestedForUserId, p.userId),
              eq(approvalRequests.kind, "memory.write"),
              eq(approvalRequests.status, "pending"),
              sql`${approvalRequests.expiresAt}>clock_timestamp()`,
            ),
          )
          .for("share");
        if (!existing) refuseMcp("conflict");
      } else {
        if (!scan || (p.source.kind === "device" && p.source.tainted)) refuseMcp();
        await ctx.recheck();
        const proposed = await memory.propose(tx, change, scan);
        if ("refused" in proposed) refuseMcp(proposed.refused === "version_conflict" ? "conflict" : "denied");
        approvalId = proposed.approvalId;
        await receipt.complete(approvalId);
      }
      return {
        response: { status: "ok", name: "memory", result: { op: "propose", state: "pending", approvalId } },
        sources: [source],
      };
    };
  const handler = run();
  handler.prepare = async ({ authorized, signal }, call) => {
    if (call.name !== "memory" || call.arguments.op !== "propose") return run();
    const input = call.arguments;
    const scan = await authorized(async (tx, p) => {
      if (p.source.kind === "device" && p.source.tainted) return null;
      return { organizationId: p.organizationId, change: await proposal(memory, tx, p, input) };
    });
    if (!scan) return run();
    signal.throwIfAborted();
    return run(await memory.prescan(scan.organizationId, scan.change));
  };
  return handler;
}
