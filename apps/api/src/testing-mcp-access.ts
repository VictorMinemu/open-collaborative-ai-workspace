import { randomUUID } from "node:crypto";
import { mcpConversationSource } from "./modules/chat";
import type { McpSource } from "./modules/ocw-mcp";
import { ok } from "./testing-tool-approvals";
import { mcpFixture } from "./testing-workspace-mcp";
import { createTeamProject, linkRepo } from "./testing-workzone";

export function mcpAccessFixture() {
  const setup = mcpFixture();
  return async (project = false) => {
    const w = setup();
    const { f, owner, open, ref } = w;
    const { core, workSession } = f.stack.built;
    const actor = { organizationId: f.orgA, userId: f.samId };
    const id = (
      await ok(
        f.victor.request("POST", "/api/v1/channels", {
          name: `workspace-${randomUUID().slice(0, 8)}`,
          visibility: "private",
        }),
      )
    ).id as string;
    const add = (userId: string) =>
      ok(f.victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: userId }));
    await add(f.samId);
    await add(owner.userId);
    let unitId: string | undefined;
    if (project) {
      await add(f.martaId);
      const team = await createTeamProject(f.stack, f.victor, {
        name: `Readers ${randomUUID().slice(0, 8)}`,
        members: [{ userId: f.samId }, { userId: f.martaId }],
      });
      unitId = team.unitId;
      await linkRepo(f.stack, {
        organizationId: f.orgA,
        projectId: w.projectId,
        deviceId: ref.deviceId,
        linkedBy: f.victorId,
        unitId,
      });
    }
    const lease = await open(false, project ? "project" : "people");
    const source = mcpConversationSource(id);
    const bind = (sources: readonly McpSource[] = [source]) =>
      core.db.withTenant(actor, async (tx) => {
        const p = await workSession.resolveMcpPrincipal(tx, ref, lease);
        return !!p && workSession.retainMcpSources(tx, p, sources);
      });
    return { ...w, ...lease, core, workSession, id, actor, add, source, bind, unitId };
  };
}
