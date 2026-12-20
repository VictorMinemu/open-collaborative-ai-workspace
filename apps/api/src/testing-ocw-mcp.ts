import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL, OcwMcpScope, type OcwMcpTarget } from "@ocw/contracts";
import type { McpAuthority } from "./modules/ocw-mcp";
import { keysTask } from "./testing-keys";
import { mcpAccessFixture } from "./testing-mcp-access";
import { ok, seedTurn } from "./testing-tool-approvals";

export function workspaceFixture() {
  const setup = mcpAccessFixture();
  return async () => {
    const w = await setup();
    const { workSession, f, actor, id } = w;
    const service = f.stack.built.workspaceMcp;
    const device: McpAuthority = {
      ...actor,
      resolve: (tx) => workSession.resolveMcpPrincipal(tx, w.ref, w),
      retain: workSession.retainMcpSources,
    };
    const link = {
      kind: "client" as const,
      policyId: randomUUID(),
      linkId: randomUUID(),
      generation: 1,
      revision: 1,
    };
    function client(
      resources: OcwMcpTarget[] = [{ kind: "conversation", id }],
      userId = f.samId,
      scopes = OcwMcpScope.options.slice(),
      source = link,
    ): McpAuthority {
      return {
        organizationId: f.orgA,
        userId,
        resolve: async () => ({
          organizationId: f.orgA,
          userId,
          readers: [userId],
          scopes,
          resources,
          source,
        }),
      };
    }
    const dispatch = (name: string, args: unknown, auth: McpAuthority = device) =>
      service.dispatch(auth, { name, arguments: args }, { protocol: OCW_MCP_PROTOCOL });
    const post = async (body: string, threadRootId?: string, conversationId = id) =>
      (
        await ok(
          f.sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
            body,
            ...(threadRootId ? { threadRootId } : {}),
          }),
        )
      ).id as string;
    const task = async () => {
      const turn = await seedTurn(f, { conversationId: id, conversationKind: "channel" });
      const taskId = await keysTask(f, turn);
      await f.su.query("update app.bot_tasks set thread_root_id=$2 where id=$1", [taskId, turn.messageId]);
      return taskId;
    };
    return { ...w, dispatch, post, task, deviceAuth: device, client, link };
  };
}
