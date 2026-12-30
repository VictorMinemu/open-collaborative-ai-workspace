import { randomUUID } from "node:crypto";
import type { WorkSession, WorkspaceMcpStatus } from "@ocw/contracts";
import {
  BUILTIN_TOOLS,
  Id,
  OCW_MCP_TOOLS,
  OcwMcpName,
  OcwMcpScope,
  WORKSPACE_ONLY_MCP_SCOPES,
  type WorkspaceMcpCapability,
  type WorkspaceMcpGrant,
  type WorkspaceMcpLease,
} from "@ocw/contracts";
import {
  agentToolCalls,
  agentTurns,
  botTasks,
  botWorkSessions,
  devices,
  orgMembers,
  projects,
  type Tx,
  tenantOf,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DeviceCommandRow, DeviceHub, DeviceRef } from "../device";
import type { McpPrincipal } from "../ocw-mcp";
import type { PermissionService } from "../organization";
import { botLayerForSession, loadBotProfile } from "./bot-profile";
import { loadControlsContext } from "./context";
import { highestAvailableMode } from "./controls";
import { sessionFactsForUsers } from "./facts";
import { retainedTurnAllowed } from "./mcp-audience";
import type { SessionRow, WorkSessionService } from "./service";
import { readers, stillReading } from "./visibility";

type Deps = { perms: PermissionService; service: Pick<WorkSessionService, "lock"> };
type Prompt = typeof workPrompts.$inferSelect;

/** Include explicit administrators in the possible audience, without changing the
 * normal list of notified viewers. The resolver still decides each person's read. */
export async function mcpReaders(tx: Tx, perms: PermissionService, session: SessionRow) {
  const visible = await readers(tx, perms, session);
  const admins = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.role, "admin"), isNull(orgMembers.deactivatedAt)));
  const extra = await stillReading(
    tx,
    perms,
    session,
    admins.map((a) => a.id),
  );
  return [...new Set([...visible.map((x) => x.userId), ...extra])].sort();
}

/**
 * The person whose request made the bot write `p`. `botWorkSessions.requesterUserId` is only who asked for the session,
 * and anybody the bot answers can have it prompt that session again. The prompt's operation is the bot's own tool call,
 * recorded by the API, and that call's turn has the person. Null without such a call, or once that turn was stopped.
 */
async function askerOf(tx: Tx, p: Prompt): Promise<{ userId: string; tainted: boolean } | null> {
  if (!p.operationId || !p.authorAgentId) return null;
  const [turn] = await tx
    .select({ userId: agentTurns.userId, tainted: agentTurns.tainted, stopped: agentTurns.stoppedAt })
    .from(agentToolCalls)
    .innerJoin(
      agentTurns,
      and(
        eq(agentTurns.eventId, agentToolCalls.eventId),
        eq(agentTurns.agentId, agentToolCalls.agentId),
        eq(agentTurns.userId, agentToolCalls.userId),
      ),
    )
    .where(
      and(
        eq(agentToolCalls.id, p.operationId),
        eq(agentToolCalls.agentId, p.authorAgentId),
        eq(agentToolCalls.decision, "allowed"),
        inArray(agentToolCalls.tool, [BUILTIN_TOOLS.workSessionStart, BUILTIN_TOOLS.workSessionPrompt]),
      ),
    );
  return turn && !turn.stopped ? turn : null;
}

async function sponsor(tx: Tx, perms: PermissionService, s: SessionRow, p: Prompt) {
  if (!p.authorAgentId || s.startedByAgentId !== p.authorAgentId) return null;
  const [row] = await tx
    .select({ bot: botWorkSessions, tainted: agentTurns.tainted, stopped: agentTurns.stoppedAt })
    .from(botWorkSessions)
    .innerJoin(
      agentTurns,
      and(
        eq(agentTurns.eventId, botWorkSessions.originEventId),
        eq(agentTurns.messageId, botWorkSessions.originMessageId),
        eq(agentTurns.conversationId, botWorkSessions.originConversationId),
        eq(agentTurns.userId, botWorkSessions.requesterUserId),
        eq(agentTurns.agentId, botWorkSessions.agentId),
      ),
    )
    .where(and(eq(botWorkSessions.workSessionId, s.id), eq(botWorkSessions.agentId, p.authorAgentId)));
  if (
    !row ||
    row.stopped ||
    row.bot.stoppedByAgent ||
    p.authorUserId !== row.bot.sponsorUserId ||
    row.bot.sponsorUserId !== s.createdBy
  )
    return null;
  const { bot } = row;
  if (bot.taskId) {
    const [task] = await tx
      .select({ id: botTasks.id })
      .from(botTasks)
      .where(
        and(
          eq(botTasks.id, bot.taskId),
          eq(botTasks.agentId, bot.agentId),
          eq(botTasks.requesterUserId, bot.requesterUserId),
          inArray(botTasks.status, ["running", "waiting"]),
          isNull(botTasks.finishedAt),
          sql`${botTasks.deadlineAt}>clock_timestamp()`,
        ),
      );
    if (!task) return null;
  }
  const profile = await loadBotProfile(tx, p.authorAgentId);
  if (!profile || bot.profileId !== profile.id || profile.sponsorUserId !== p.authorUserId) return null;
  const layer = await botLayerForSession(tx, perms, s);
  if (!layer || layer.agentId !== bot.agentId) return null;
  const asker = await askerOf(tx, p);
  if (!asker) return null;
  return {
    layer,
    tainted: row.tainted || asker.tainted,
    requesterId: asker.userId,
    agentId: bot.agentId,
    sponsorId: bot.sponsorUserId,
  };
}

/** 07.42: the connector bridge (`connector-principal.ts`) applies the same sponsor rule. */
export { sponsor as promptSponsor };

/** Neither the device owner nor the creator is assumed to be the person
 * executing the current prompt. Every use resolves under the same session lock. */
export async function resolveMcpPrincipal(
  tx: Tx,
  { perms, service }: Deps,
  device: DeviceRef,
  lease: WorkspaceMcpLease,
  beforeSend = false,
): Promise<McpPrincipal | null> {
  const { organizationId, userId: actor } = tenantOf(tx);
  if (device.organizationId !== organizationId) return null;
  const s = await service.lock(tx, lease.sessionId);
  if (
    !s ||
    s.folderPreparationId ||
    s.deviceId !== device.deviceId ||
    s.mcpGeneration !== lease.generation ||
    s.status !== "running"
  )
    return null;
  const [bound] = await tx
    .select({ id: devices.id })
    .from(devices)
    .innerJoin(projects, eq(projects.deviceId, devices.id))
    .where(
      and(
        eq(devices.id, s.deviceId),
        eq(devices.ownerUserId, device.ownerUserId),
        isNull(devices.revokedAt),
        eq(devices.status, "online"),
        eq(projects.id, s.projectId),
        isNull(projects.removedAt),
      ),
    );
  if (!bound) return null;
  const participating = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        or(
          inArray(workPrompts.status, ["running", "dispatched"]),
          eq(workPrompts.steeredInto, lease.promptId),
        ),
      ),
    );
  const p = participating.find(
    (x) =>
      x.id === lease.promptId &&
      (x.status === "running" || (beforeSend && x.status === "dispatched")) &&
      !x.steeredInto,
  );
  if (
    !p?.permissionMode ||
    p.completedAt ||
    participating.some(
      (x) =>
        x.id !== p.id &&
        (x.steeredInto !== p.id || x.authorUserId !== p.authorUserId || x.authorAgentId !== p.authorAgentId),
    )
  )
    return null;
  const sponsored = s.startedByAgentId || p.authorAgentId ? await sponsor(tx, perms, s, p) : null;
  if ((s.startedByAgentId || p.authorAgentId) && !sponsored) return null;
  const userId = sponsored?.requesterId ?? p.authorUserId;
  if (actor !== null && actor !== userId) return null;
  const audience = await mcpReaders(tx, perms, s);
  if (![userId, p.authorUserId, device.ownerUserId].every((id) => audience.includes(id))) return null;
  const tainted =
    s.mcpTainted || !!s.taintedAt || !!sponsored?.tainted || participating.some((x) => x.tainted);
  const controlling = [...new Set([userId, p.authorUserId])];
  for (const id of controlling) {
    const control = await loadControlsContext(tx, perms, {
      deviceId: s.deviceId,
      userId: id,
      runtime: s.runtime,
      projectId: s.projectId,
      inSession: true,
      ...(sponsored ? { agent: { ...sponsored.layer, tainted } } : {}),
    });
    if (
      !control ||
      control.revoked ||
      !control.ctx.catalog ||
      highestAvailableMode(control.ctx, s.model, p.permissionMode) !== p.permissionMode
    )
      return null;
  }
  const decider = await perms.usersDecider(tx, audience);
  const facts = await sessionFactsForUsers(tx, s, audience);
  if (facts.size !== audience.length) return null;
  // ADR-0117 §6: only the words of the person in the turn connect or manage accounts, and never in plan mode. Another
  // session's agent wrote a prompt with a source (ADR-0158).
  const mayConnect =
    !sponsored &&
    p.permissionMode !== "plan" &&
    participating.every((x) => !x.proposedByAgentId && !x.sourceSessionId);
  const scopes: OcwMcpScope[] = [];
  for (const name of OcwMcpName.options) {
    if (!mayConnect && WORKSPACE_ONLY_MCP_SCOPES.some((s) => s === OCW_MCP_TOOLS[name].scopes[0])) continue;
    const forTool = (id: string) => ({ ...facts.get(id)!, tool: `mcp__ocw__${name}` });
    if (
      decider.allowed(audience, "work_session.read", forTool).length !== audience.length ||
      decider.allowed(controlling, "work_session.prompt", forTool).length !== controlling.length
    )
      continue;
    scopes.push(...OCW_MCP_TOOLS[name].scopes);
  }
  if (!scopes.length) return null;
  return {
    organizationId,
    userId,
    readers: audience,
    scopes,
    resources: null,
    source: {
      kind: "device",
      workSessionId: s.id,
      deviceId: s.deviceId,
      promptId: p.id,
      permissionMode: p.permissionMode,
      generation: lease.generation,
      tainted,
      ...(sponsored ? { agentId: sponsored.agentId, sponsorId: sponsored.sponsorId } : {}),
    },
  };
}

/** The command has been hydrated. Check live state again before creating an ephemeral grant.
 * A start can install the server, but has no prompt and no usable call generation. */
export async function grantMcpCommand(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  cmd: DeviceCommandRow,
  capability: WorkspaceMcpCapability | undefined,
  supported: readonly OcwMcpScope[],
): Promise<WorkspaceMcpGrant | undefined> {
  if (
    !cmd.workSessionId ||
    cmd.deviceId !== device.deviceId ||
    tenantOf(tx).organizationId !== device.organizationId
  )
    return;
  const s = await deps.service.lock(tx, cmd.workSessionId);
  if (!s || s.readOnly || s.deviceId !== device.deviceId) return;
  // A reserved folder runs only with the authority of its staged generation.
  // A device-wide workspace capability covers ordinary sessions on that host.
  if (s.folderPreparationId) {
    if (s.mcpBound) throw Error("Retained context unavailable");
    return;
  }
  const supportedHere = capability?.runtimes.some((r) => r === s.runtime);
  if (s.mcpBound && !supportedHere) throw Error("Retained context unavailable");
  if (!capability || !supportedHere) return;
  const generation = randomUUID(),
    version = 1,
    protocol = capability.protocol;
  if (cmd.kind === "session.start") {
    if (s.mcpBound && !(await retainedTurnAllowed(tx, deps.perms, s, s.createdBy)))
      throw Error("Retained context unavailable");
    return { version, protocol, generation, scopes: [...supported] };
  }
  const promptId = Id.safeParse(cmd.payload.promptId);
  if (cmd.kind !== "prompt" || !promptId.success) return;
  await tx.update(workSessions).set({ mcpGeneration: generation }).where(eq(workSessions.id, s.id));
  const p = await resolveMcpPrincipal(
    tx,
    deps,
    device,
    { sessionId: s.id, promptId: promptId.data, generation },
    true,
  );
  const scopes = supported.filter((scope) => p?.scopes.includes(scope));
  if (!p || !scopes.length) {
    if (s.mcpBound) throw Error("Retained context unavailable");
    await tx.update(workSessions).set({ mcpGeneration: null }).where(eq(workSessions.id, s.id));
    return;
  }
  return { version, protocol, generation, scopes };
}

/** Compare the generation so a closing socket cannot retire a newer call. */
export async function retireMcpGeneration(tx: Tx, device: DeviceRef, sessionId: string, generation: string) {
  if (device.organizationId !== tenantOf(tx).organizationId) return;
  await tx
    .update(workSessions)
    .set({ mcpGeneration: null })
    .where(
      and(
        eq(workSessions.id, sessionId),
        eq(workSessions.deviceId, device.deviceId),
        eq(workSessions.mcpGeneration, generation),
      ),
    );
}

/** Do not advertise another controller's grant, including to the owner of
 * the device. A stale or remote socket does not prove a usable operation. */
export async function workspaceStatusForViewer(
  tx: Tx,
  deps: Deps,
  hub: DeviceHub,
  s: Pick<WorkSession, "id" | "deviceId" | "runtime">,
): Promise<WorkspaceMcpStatus> {
  const unavailable = { status: "unavailable" as const };
  const offer = hub.workspaceOffer(s.deviceId, s.id, s.runtime);
  const viewer = tenantOf(tx);
  if (!offer || !viewer.userId || offer.device.organizationId !== viewer.organizationId) return unavailable;
  if (!offer.supported) return { status: "unsupported" };
  if (!offer.current) return unavailable;
  const { promptId, grant } = offer.current;
  const p = await resolveMcpPrincipal(tx, deps, offer.device, {
    sessionId: s.id,
    promptId,
    generation: grant.generation,
  });
  if (
    !p ||
    p.userId !== viewer.userId ||
    p.source.kind !== "device" ||
    hub.workspaceOffer(s.deviceId, s.id, s.runtime)?.current?.grant !== grant
  )
    return unavailable;
  const restrict = p.source.tainted || !!p.source.agentId;
  const operations = OcwMcpScope.options.filter(
    (scope) =>
      p.scopes.includes(scope) &&
      grant.scopes.includes(scope) &&
      !(restrict && (scope === "chat:post" || scope === "agent:ask" || scope === "memory:propose")),
  );
  return operations.length ? { status: "available", operations } : unavailable;
}
