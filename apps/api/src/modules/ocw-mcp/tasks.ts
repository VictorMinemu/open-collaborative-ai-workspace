import { taskForMember, taskSource } from "../agent-channel";
import { mcpConversationSource } from "../chat";
import type { PermissionService } from "../organization";
import { mcpPage } from "./cursor";
import { type McpHandler, permitsTarget, refuseMcp } from "./dispatch";
import { claimInvocation } from "./receipts";

export function createMcpTasks(perms: PermissionService): McpHandler {
  return async (ctx, call) => {
    if (call.name !== "tasks") refuseMcp();
    const input = call.arguments,
      p = ctx.principal;
    const page = input.op === "list" ? mcpPage(ctx, "tasks", input) : null;
    const held: { receipt?: Awaited<ReturnType<typeof claimInvocation>> } = {};
    const data = await taskForMember(
      ctx.tx,
      ctx.core,
      perms,
      p.readers,
      p.userId,
      input,
      page?.position ?? 0,
      page?.limit ?? 1,
      (id, taskId) => permitsTarget(p, "conversation", id) && (!taskId || permitsTarget(p, "task", taskId)),
      p.resources?.filter((r) => r.kind === "task").map((r) => r.id) ?? null,
      async (source) => {
        if (input.op !== "stop") refuseMcp();
        held.receipt = await claimInvocation(ctx, call, input.requestId, source);
        return !held.receipt.prior;
      },
    );
    if (!data) refuseMcp();
    const items = data.items.map(({ task, conversationId }) => ({
      conversationId,
      taskId: task.id,
      state: task.status,
    }));
    const sources = data.items.map(({ task, conversationId }) => taskSource(task, conversationId));
    if (input.op === "list" && page) {
      sources.push(mcpConversationSource(input.conversationId));
      return {
        response: {
          status: "ok",
          name: "tasks",
          result: {
            op: "list",
            items,
            cursor: data.more ? page.next((page.position ?? 0) + page.limit) : null,
          },
        },
        sources,
      };
    }
    const task = items[0];
    if (!task || input.op === "list") refuseMcp();
    if (held.receipt) await held.receipt.complete(task.taskId);
    return { response: { status: "ok", name: "tasks", result: { op: input.op, task } }, sources };
  };
}
