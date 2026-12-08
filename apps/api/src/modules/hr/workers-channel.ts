import type { HrWorkersChannelCreated } from "@ocw/contracts";
import { conversations, hrSettings, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { addMember, type ConversationRow, createChannel } from "../chat";
import { orgResource, type PermissionService } from "../organization";
import { liveHrAgentId } from "./access";

/**
 * Phase 07.20 (D-05, D-27, PD-22, PD-24; ADR-0055): the workers channel, the one place the HR agent may ask the team
 * whether someone is around (a fixed presence sentence, plan 12). A manager either chooses an existing public channel
 * (`PATCH /hr/settings`) or creates one here; either way the HR agent becomes a member and the setting points at it.
 * Creating goes through chat's own `createChannel` (the same insert, owner, audit and events as `POST /channels`) and
 * only for a caller the resolver allows `channel.create`: HR never creates a channel its manager could not.
 */

type ChatCore = Pick<Core, "audit" | "realtime">;

/** A live public channel of the tenant, else 400 `not_a_channel` (a DM, group, AI chat or private channel never is). */
export async function requireWorkersChannel(tx: Tx, conversationId: string): Promise<ConversationRow> {
  const [conv] = await tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), isNull(conversations.archivedAt)))
    .limit(1);
  if (conv?.kind !== "channel" || conv.visibility !== "public") {
    throw new HttpError(400, "not_a_channel", "Choose a public channel for the workers channel");
  }
  return conv;
}

/** Adds the HR agent to the workers channel (idempotent: an agent already there changes nothing). */
export async function ensureWorkersMember(
  tx: Tx,
  deps: ChatCore,
  conv: ConversationRow,
  agentId: string | null,
): Promise<void> {
  if (!agentId) return;
  await addMember(
    tx,
    { audit: deps.audit, realtime: deps.realtime },
    conv,
    { kind: "agent", id: agentId },
    { reason: "hr_workers_channel" },
  );
}

/**
 * Points the settings at `conv` and keeps the HR agent in it. Audited `hr.workers_channel_set { conversationId }`
 * (ids only). The caller holds the HR lens and has checked the channel (`requireWorkersChannel`).
 */
export async function setWorkersChannel(
  tx: Tx,
  deps: ChatCore,
  settingsId: string,
  agentId: string | null,
  conv: ConversationRow,
): Promise<void> {
  await tx
    .update(hrSettings)
    .set({ workersConversationId: conv.id, updatedAt: sql`now()` })
    .where(eq(hrSettings.id, settingsId));
  await ensureWorkersMember(tx, deps, conv, await liveHrAgentId(tx, agentId));
  await deps.audit.record(tx, {
    action: "hr.workers_channel_set",
    resourceType: "hr_settings",
    resourceId: settingsId,
    metadata: { conversationId: conv.id },
  });
}

/** Whether the request's user may create channels (the resolver's `channel.create` at organization scope). */
export function mayCreateChannels(perms: PermissionService, req: FastifyRequest, tx: Tx): Promise<boolean> {
  return perms.can(req, tx, "channel.create", orgResource());
}

/**
 * `POST /hr/workers-channel`: a new public channel named `name`, created as the caller through `createChannel`, the HR
 * agent added and the setting pointed at it. The route already decided `hr.manage` (and holds the lens); this decides
 * `channel.create` for the same caller (403 with the resolver's denial otherwise, nothing created). 409
 * `not_set_up` before setup; 409 `channel_exists` on a taken name.
 */
export async function createWorkersChannel(
  core: ChatCore,
  perms: PermissionService,
  tx: Tx,
  req: FastifyRequest,
  name: string,
): Promise<HrWorkersChannelCreated> {
  const [settings] = await tx
    .select({ id: hrSettings.id, agentId: hrSettings.agentId })
    .from(hrSettings)
    .limit(1);
  if (!settings) throw new HttpError(409, "not_set_up", "Set HR up first");
  await perms.assertCan(req, tx, "channel.create", orgResource());
  const auth = authOf(req);
  const conv = await createChannel(
    tx,
    { audit: core.audit, realtime: core.realtime },
    { userId: auth.userId, sessionId: auth.sessionId },
    { name, visibility: "public", layout: "text", unit: null },
  );
  await setWorkersChannel(tx, core, settings.id, settings.agentId, conv);
  return { conversationId: conv.id };
}
