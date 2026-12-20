import type { GrowthSettingsUpdate } from "@ocw/contracts";
import { memoryGrowthRuns, memoryGrowthSettings, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { GrowthDeps } from "./modules/memory-growth";
import { createModelGateway } from "./modules/model-gateway";
import { createPermissionService } from "./modules/organization";
import type { GrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

export function growthContext(s: GrowthWorld) {
  const { core, approvals, memory, storage } = s.stack.built;
  const deps: GrowthDeps = {
    core,
    memory,
    storage,
    approvals,
    automations: s.stack.built.automation.proposals,
    perms: createPermissionService(core),
    modelGateway: createModelGateway(core),
  };
  const owner = { organizationId: s.orgA, ownerUserId: s.anaId, agentId: s.nova };
  const asOwner = <T>(fn: (tx: Tx) => Promise<T>) =>
    core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, fn);
  const enroll = async (patch: Partial<GrowthSettingsUpdate> = {}) =>
    ok(
      s.ana.request("PATCH", `/api/v1/me/agents/${s.nova}/memory-review`, {
        expectedVersion: 0,
        enabled: true,
        memory: true,
        patterns: false,
        skills: false,
        style: false,
        completions: false,
        sharedScopeId: null,
        timeZone: "UTC",
        model: { backend: "mock", provider: "mock", modelId: "mock-1" },
        allowMetered: false,
        ...patch,
      }),
    );
  const night = async () =>
    asOwner(async (tx) => {
      const [settings] = await tx
        .select()
        .from(memoryGrowthSettings)
        .where(eq(memoryGrowthSettings.agentId, s.nova));
      const [run] = await tx
        .insert(memoryGrowthRuns)
        .values({
          ...owner,
          trigger: "nightly",
          revision: settings!.revision,
          windowStart: settings!.enrolledAt!,
          windowEnd: sql`clock_timestamp()`,
        })
        .returning();
      return run!;
    });
  return { owner, asOwner, deps, enroll, night };
}

/** The fixture has an unscoped private channel. Give it the team's real recipient set. */
export async function salesChannel(s: GrowthWorld) {
  await s.su.query("update app.conversations set unit_id=$1 where id=$2", [s.sales, s.conv.ventas]);
  await s.su.query(
    `insert into app.conversation_members(conversation_id,organization_id,member_kind,member_id,role)
 select $1,$2,'user',user_id,'member' from app.org_members where organization_id=$2 on conflict do nothing`,
    [s.conv.ventas, s.orgA],
  );
}
