import { type Agent, EventTypes, type ModelProviderKind } from "@ocw/contracts";
import { agents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, like, or } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest, conflict } from "../../lib/errors";
import { nextFreeUsername, slugifyUsername } from "./providers";
import { type AgentUnit, isModelAllowed, notifyCell, publishAgent, toAgentDto } from "./service";

export type AgentRow = typeof agents.$inferSelect;

/** A shared (team-scope) persona to create; the caller already decided who may create it. */
export interface TeamAgentInput {
  name: string;
  /** Omit to derive one from the name (`base`, `base-2`, …). */
  username?: string | undefined;
  avatarUrl?: string | null | undefined;
  description?: string | null | undefined;
  instructions: string;
  modelProvider: ModelProviderKind;
  modelId: string;
  /** A department, team or project persona; null = the organization. */
  unit: AgentUnit | null;
  ownerUserId: string | null;
  /** Per-bot capability toggles (partial; the capability model fills the rest). Default: none stored. */
  capabilities?: Record<string, unknown> | undefined;
}

/** A supplied handle is exact. Only ordinary unnamed creations may derive a free suffix. */
export async function availableTeamUsername(tx: Tx, name: string, username?: string) {
  if (username) {
    const [taken] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.username, username), isNull(agents.deletedAt)));
    if (taken) throw conflict(`@${username} is already taken`, "username_taken");
  } else {
    const base = slugifyUsername(name);
    const rows = await tx
      .select({ username: agents.username })
      .from(agents)
      .where(
        and(isNull(agents.deletedAt), or(eq(agents.username, base), like(agents.username, `${base}-%`))),
      );
    username = nextFreeUsername(base, new Set(rows.map((r) => r.username)));
  }
  return username;
}

/**
 * Creates a team persona after the caller's permission decision (`POST /agents`, `POST /hr/setup`): the model must be
 * in the organization's bot list, the username is free (or derived), the row is inserted, audited `agent.created` with
 * ids only (T-06-07-05), published to its readers and the cell is told to provision it. Throws 400
 * `model_not_allowed` and 409 `username_taken`; a concurrent insert surfaces as a unique violation for the caller.
 */
export async function createTeamAgent(
  core: Core,
  tx: Tx,
  input: TeamAgentInput,
  actor: { userId: string; sessionId?: string | null; delegation?: { targetId: string; approvalId: string } },
): Promise<{ row: AgentRow; dto: Agent }> {
  if (!(await isModelAllowed(core, tx, input.modelProvider, input.modelId))) {
    throw badRequest("This model is not in the organization's allowed list", "model_not_allowed");
  }
  const username = await availableTeamUsername(tx, input.name, input.username);
  const [row] = await tx
    .insert(agents)
    .values({
      ...(actor.delegation ? { id: actor.delegation.targetId } : {}),
      organizationId: tenantOf(tx).organizationId,
      name: input.name,
      username,
      avatarUrl: input.avatarUrl ?? null,
      description: input.description || null,
      instructions: input.instructions,
      modelProvider: input.modelProvider,
      modelId: input.modelId,
      status: "provisioning",
      createdBy: actor.userId,
      ownerUserId: input.ownerUserId,
      unitId: input.unit?.id ?? null,
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    })
    .returning();
  if (!row) throw new Error("agent insert failed");
  const dto = toAgentDto(row, input.unit);
  await core.audit.record(tx, {
    action: "agent.created",
    userId: actor.userId,
    actorId: actor.userId,
    resourceType: "agent",
    resourceId: row.id,
    agentId: row.id,
    ...(actor.sessionId !== undefined ? { sessionId: actor.sessionId } : {}),
    // Ids only (T-06-07-05).
    metadata: {
      ...(actor.delegation
        ? { approvalId: actor.delegation.approvalId }
        : {
            username,
            model: `${input.modelProvider}/${input.modelId}`,
          }),
      runtime: "openclaw",
      unitId: row.unitId,
      ownerUserId: row.ownerUserId,
    },
  });
  await publishAgent(core, tx, EventTypes.agentCreated, dto);
  await notifyCell(core, tx, "agent.created", row.id);
  return { row, dto };
}
