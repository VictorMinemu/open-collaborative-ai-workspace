import {
  type Agent,
  CHAT_MODELS_MAX,
  canonicalJson,
  DelegationProposal,
  DelegationReview,
  EventTypes,
  type UpdateAgentRequest,
} from "@ocw/contracts";
import { agents, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { setAgentDmsArchived } from "../chat";
import type { AgentRow } from "./create";
import { personalModels } from "./personal";
import {
  type AgentUnit,
  agentAudience,
  botModels,
  isModelAllowed,
  loadAgentUnit,
  notifyCell,
  publishAgent,
  toAgentDto,
} from "./service";

/** Fields the OpenClaw cell provisions from; changing one re-provisions the bot. */
const CELL_FIELDS = [
  "chatModels",
  "name",
  "username",
  "instructions",
  "modelProvider",
  "modelId",
  "description",
] as const;

/**
 * Set as the status message when an admin (not the owner) disables a personal bot: the owner may still edit
 * it but cannot switch it back on; only someone holding `bot.manage` can (BOT-01 governance).
 */
export const GOVERNANCE_DISABLED_MESSAGE = "Disabled by a workspace admin";

export async function lockConfigurationTarget(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
    .for("update");
  return row;
}
interface Configuration {
  row: AgentRow;
  unit: AgentUnit | null;
  target: AgentUnit | null;
  body: UpdateAgentRequest;
  auth: { userId: string; sessionId: string | null };
  owner: boolean;
  governance: boolean;
  approvalId?: string;
}

/** The route and the approved delegation both decide their own authority, then
 * use one locked mutation, one normal audit event and one reconciliation hint. */
export async function configureAgent(core: Core, tx: Tx, input: Configuration): Promise<Agent> {
  const { row, unit, target, body, auth, owner, governance } = input;
  const personal = row.scope === "personal";
  const before = await agentAudience(tx, row);

  const provider = body.modelProvider ?? row.modelProvider;
  const modelId = body.modelId ?? row.modelId;
  let chatModels = row.chatModels;
  if (body.chatModels !== undefined) {
    if (personal) throw badRequest("Personal agents use the personal model policy", "personal_bot");
    const allowed = new Set((await botModels(core, tx)).map((m) => `${m.provider}/${m.modelId}`));
    const refs = [...new Set(body.chatModels)].filter((ref) => ref !== `${provider}/${modelId}`);
    if (refs.length >= CHAT_MODELS_MAX)
      throw new HttpError(
        422,
        "chat_model_limit",
        `Choose up to ${CHAT_MODELS_MAX} models including the default.`,
      );
    if (refs.some((ref) => !allowed.has(ref)))
      throw new HttpError(422, "model_not_allowed", "Choose models allowed by your organization.");
    if (refs.length !== chatModels.length || refs.some((ref, i) => ref !== chatModels[i])) chatModels = refs;
  }
  const modelChanged = provider !== row.modelProvider || modelId !== row.modelId;
  if (modelChanged) {
    const allowed = personal
      ? (await personalModels(core, tx)).some((m) => m.provider === provider && m.modelId === modelId)
      : await isModelAllowed(core, tx, provider, modelId);
    if (!allowed) {
      throw badRequest(
        personal
          ? "This model is not allowed for personal bots"
          : "This model is not in the organization's allowed list",
        "model_not_allowed",
      );
    }
  }
  if (body.username && body.username !== row.username) {
    const [taken] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.username, body.username), isNull(agents.deletedAt)));
    if (taken) throw conflict(`@${body.username} is already taken`, "username_taken");
  }
  if (
    body.enabled === true &&
    row.status === "disabled" &&
    owner &&
    row.statusMessage === GOVERNANCE_DISABLED_MESSAGE
  ) {
    throw forbidden("A workspace admin disabled this bot; ask them to enable it", "disabled_by_admin");
  }

  const next = {
    name: body.name ?? row.name,
    chatModels,
    username: body.username ?? row.username,
    avatarUrl: body.avatarUrl === undefined ? row.avatarUrl : body.avatarUrl,
    description: body.description === undefined ? row.description : body.description || null,
    instructions: body.instructions ?? row.instructions,
    modelProvider: provider,
    modelId,
    unitId: personal ? row.unitId : (target?.id ?? null),
    ownerUserId: personal || body.ownerUserId === undefined ? row.ownerUserId : body.ownerUserId,
    // 07.23 (D-08, R11): a key of the closed palette (the schema refuses anything else, null included),
    // under the same gate as every other field (`bot.configure`: a personal agent's owner only).
    color: body.color ?? row.color,
  };
  const changed = (Object.keys(next) as Array<keyof typeof next>).filter((k) => next[k] !== row[k]);
  const cellChanged = changed.some((k) => (CELL_FIELDS as readonly string[]).includes(k));

  let status = row.status;
  let reason: "agent.updated" | "agent.disabled" | "agent.enabled" | null = cellChanged
    ? "agent.updated"
    : null;
  if (body.enabled === false && row.status !== "disabled") {
    status = "disabled";
    reason = "agent.disabled";
  } else if (body.enabled === true && row.status === "disabled") {
    status = "provisioning";
    reason = "agent.enabled";
  } else if (cellChanged && row.status !== "disabled") {
    status = "provisioning";
  }
  if (!changed.length && status === row.status) {
    return toAgentDto(row, unit);
  }

  const statusMessage =
    status === row.status
      ? row.statusMessage
      : reason === "agent.disabled" && governance
        ? GOVERNANCE_DISABLED_MESSAGE
        : null;
  if (reason === "agent.disabled") await core.backgroundLifecycle?.lock(tx, { agentId: row.id });
  const [updated] = await tx
    .update(agents)
    .set({ ...next, status, statusMessage, updatedAt: new Date().toISOString() })
    .where(eq(agents.id, row.id))
    .returning();
  if (!updated) throw notFound("Bot not found");
  if (reason === "agent.disabled") await core.backgroundLifecycle?.suspend(tx, { agentId: row.id });
  const dto = toAgentDto(updated, target);
  // D-04: a disabled bot's chats are archived; re-enabling restores them (same transaction).
  if (reason === "agent.disabled" || reason === "agent.enabled") {
    await setAgentDmsArchived(
      tx,
      { audit: core.audit, realtime: core.realtime },
      row.id,
      reason === "agent.disabled",
    );
  }
  await core.audit.record(tx, {
    action:
      reason === "agent.disabled"
        ? "agent.disabled"
        : reason === "agent.enabled"
          ? "agent.enabled"
          : "agent.updated",
    resourceType: "agent",
    resourceId: row.id,
    agentId: row.id,
    sessionId: auth.sessionId,
    actorId: auth.userId,
    userId: auth.userId,
    metadata: {
      changed,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      ...(modelChanged ? { model: `${provider}/${modelId}` } : {}),
      ...(personal
        ? { scope: "personal", ownerUserId: row.ownerUserId }
        : { unitId: updated.unitId, ownerUserId: updated.ownerUserId }),
      ...(governance ? { governance: true } : {}),
    },
  });
  // Users who lost the persona (a move, an owner change) are told on their own topic.
  await publishAgent(core, tx, EventTypes.agentUpdated, dto, before);
  if (reason) await notifyCell(core, tx, reason, row.id);
  return dto;
}

const changed = () => conflict("Review the current team bot again.", "delegation_changed");
type EditChange = Extract<DelegationReview["change"], { operation: "configure" }>;

/** Row version includes indirect or reverted edits, even if a name is restored. */
export async function delegatedConfiguration(tx: Tx, actingId: string, requesterId: string, input: unknown) {
  const parsed = DelegationProposal.safeParse(input);
  if (!parsed.success || parsed.data.operation !== "configure" || parsed.data.targetId === actingId)
    throw changed();
  const { targetId, changes } = parsed.data;
  const row = await lockConfigurationTarget(tx, targetId);
  if (row?.scope !== "team" || row.status !== "ready") throw changed();
  const unit = await loadAgentUnit(tx, row.unitId);
  if (row.unitId && !unit) throw changed();
  const [version] = await tx
    .select({ revision: sql<string>`xmin::text` })
    .from(agents)
    .where(eq(agents.id, row.id));
  if (!version) throw changed();
  const before = { name: row.name, description: row.description };
  const after = {
    name: changes.name ?? row.name,
    description: changes.description === undefined ? row.description : changes.description,
  };
  if (before.name === after.name && before.description === after.description) throw changed();
  // Ownership is relative to the original requester even when an independent signer
  // is reviewing. Keep the identity of an unrelated owner out of the review.
  const change: EditChange = {
    operation: "configure",
    username: row.username,
    unitName: unit?.name ?? null,
    ownerAssignment:
      row.ownerUserId === null ? "none" : row.ownerUserId === requesterId ? "requester" : "another_member",
    before,
    after,
  };
  const revision = sha256Hex(
    canonicalJson([
      "delegated-configuration",
      1,
      row.id,
      row.unitId,
      row.ownerUserId,
      version.revision,
      row.updatedAt,
      before,
    ]),
  );
  return { row, unit, change, revision };
}

export async function applyReviewedConfiguration(
  core: Core,
  tx: Tx,
  approved: { review: DelegationReview; revision: string; approvalId: string; sessionId: string | null },
) {
  const parsed = DelegationReview.safeParse(approved.review);
  if (!parsed.success || parsed.data.change.operation !== "configure") throw changed();
  const { targetId, unitId, requester, actor, change } = parsed.data;
  const body = {
    ...(change.after.name !== change.before.name ? { name: change.after.name } : {}),
    ...(change.after.description !== change.before.description
      ? { description: change.after.description }
      : {}),
  };
  const live = await delegatedConfiguration(tx, actor.id, requester.id, {
    operation: "configure",
    targetId,
    changes: body,
  });
  if (
    live.row.unitId !== unitId ||
    live.revision !== approved.revision ||
    canonicalJson(live.change) !== canonicalJson(change)
  )
    throw changed();
  return configureAgent(core, tx, {
    row: live.row,
    unit: live.unit,
    target: live.unit,
    body,
    governance: false,
    owner: false,
    auth: { userId: requester.id, sessionId: approved.sessionId },
    approvalId: approved.approvalId,
  });
}
