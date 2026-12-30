import { randomUUID } from "node:crypto";
import { type ConnectorBridgeCapability, Id, type PermissionMode } from "@ocw/contracts";
import { devices, projects, type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { WorkPromptPrincipal } from "../connectors";
import type { DeviceCommandRow, DeviceRef } from "../device";
import type { PermissionService } from "../organization";
import { loadControlsContext } from "./context";
import { highestAvailableMode } from "./controls";
import { PromptAuthority } from "./execution-grant";
import { sessionFactsForUsers } from "./facts";
import { mcpReaders, promptSponsor } from "./mcp-principal";
import type { SessionRow, WorkSessionService } from "./service";

/**
 * Phase 07.42-05 (ADR-0117 §1, §2; D-02, D-05, R-05): who a Work Zone prompt acts as when a tool of `ocw_connectors`
 * runs: the prompt's AUTHOR, or the sponsor of a bot's prompt together with the person who asked the bot.
 *
 * The lease is `work_sessions.connector_generation`. It is separate from the `ocw` workspace's `mcp_generation`:
 * nothing here reads or writes that one, so retiring one bridge never touches the other. The checks are those of
 * `resolveMcpPrincipal`, decided again on every use under the session's row lock.
 */

type Deps = { perms: PermissionService; service: Pick<WorkSessionService, "lock"> };
type Prompt = typeof workPrompts.$inferSelect;

/** What a device names in every call. Compared here, never trusted. */
export interface ConnectorLease {
  sessionId: string;
  promptId: string;
  generation: string;
}

/** The session, locked, when it is an ordinary one of this device in the transaction's organization. */
async function lockedSession(tx: Tx, { service }: Deps, device: DeviceRef, sessionId: string) {
  if (device.organizationId !== tenantOf(tx).organizationId) return null;
  const s = await service.lock(tx, sessionId);
  // A reserved folder runs only with the authority of its staged generation.
  return s && s.deviceId === device.deviceId && !s.folderPreparationId ? s : null;
}

async function deviceAndProjectLive(tx: Tx, device: DeviceRef, s: SessionRow): Promise<boolean> {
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
  return !!bound;
}

/**
 * The people behind `p`, when each of them may act in the session now: the author and, for a bot's prompt, the person
 * who asked it. Both read the session, may prompt it and may use the prompt's permission mode on this device.
 */
async function principalOf(
  tx: Tx,
  { perms }: Deps,
  device: DeviceRef,
  s: SessionRow,
  p: Prompt,
  use: { generation: string; permissionMode: PermissionMode; tainted: boolean },
): Promise<WorkPromptPrincipal | null> {
  const byAgent = s.startedByAgentId !== null || p.authorAgentId !== null;
  const sponsored = byAgent ? await promptSponsor(tx, perms, s, p) : null;
  if (byAgent && !sponsored) return null;
  const authorUserId = p.authorUserId;
  const requesterUserId = sponsored?.requesterId ?? authorUserId;
  const { organizationId, userId: actor } = tenantOf(tx);
  // The author's accounts are read in the author's own transaction only.
  if (actor !== null && actor !== authorUserId) return null;
  const readers = await mcpReaders(tx, perms, s);
  if (![requesterUserId, authorUserId, device.ownerUserId].every((id) => readers.includes(id))) return null;
  const tainted = use.tainted || !!sponsored?.tainted;
  const people = [...new Set([requesterUserId, authorUserId])];
  for (const userId of people) {
    const control = await loadControlsContext(tx, perms, {
      deviceId: s.deviceId,
      userId,
      runtime: s.runtime,
      projectId: s.projectId,
      inSession: true,
      ...(sponsored ? { agent: { ...sponsored.layer, tainted } } : {}),
    });
    if (
      !control ||
      control.revoked ||
      !control.ctx.catalog ||
      highestAvailableMode(control.ctx, s.model, use.permissionMode) !== use.permissionMode
    )
      return null;
  }
  const facts = await sessionFactsForUsers(tx, s, people);
  if (facts.size !== people.length) return null;
  const decider = await perms.usersDecider(tx, people);
  if (decider.allowed(people, "work_session.prompt", (id) => facts.get(id)!).length !== people.length)
    return null;
  return {
    kind: "work_prompt",
    organizationId,
    authorUserId,
    requesterUserId,
    sponsorAgentId: sponsored?.agentId ?? null,
    workSessionId: s.id,
    promptId: p.id,
    deviceId: s.deviceId,
    generation: use.generation,
    tainted,
    permissionMode: use.permissionMode,
  };
}

/** With a native approval open the session waits, and its turn is as alive as before. No other state has a turn. */
const HAS_TURN: readonly SessionRow["status"][] = ["running", "waiting_approval"];

/**
 * The one running turn of a session under exactly this lease, or null: the prompt runs and nobody else's text is in it.
 * `beforeSend` also accepts the prompt about to be sent. It says nothing of the device or of the people.
 */
async function runningTurn(
  tx: Tx,
  s: SessionRow,
  lease: Omit<ConnectorLease, "sessionId">,
  beforeSend = false,
): Promise<{ prompt: Prompt; permissionMode: PermissionMode; tainted: boolean } | null> {
  if (s.connectorGeneration !== lease.generation || !HAS_TURN.includes(s.status)) return null;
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
  const prompt = participating.find(
    (x) =>
      x.id === lease.promptId &&
      (x.status === "running" || (beforeSend && x.status === "dispatched")) &&
      !x.steeredInto,
  );
  if (
    !prompt?.permissionMode ||
    prompt.completedAt ||
    participating.some(
      (x) =>
        x.id !== prompt.id &&
        (x.steeredInto !== prompt.id ||
          x.authorUserId !== prompt.authorUserId ||
          x.authorAgentId !== prompt.authorAgentId),
    )
  )
    return null;
  return {
    prompt,
    permissionMode: prompt.permissionMode,
    tainted: s.mcpTainted || !!s.taintedAt || participating.some((x) => x.tainted),
  };
}

/**
 * The principal of one lease, or null: the session runs on this device under exactly this generation, and the prompt is
 * its one running turn, with no other person's text in it. `beforeSend` also accepts the prompt about to be sent.
 */
export async function resolveConnectorPrincipal(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  lease: ConnectorLease,
  beforeSend = false,
): Promise<WorkPromptPrincipal | null> {
  const s = await lockedSession(tx, deps, device, lease.sessionId);
  if (!s) return null;
  const turn = await runningTurn(tx, s, lease, beforeSend);
  if (!turn || !(await deviceAndProjectLive(tx, device, s))) return null;
  return principalOf(tx, deps, device, s, turn.prompt, {
    generation: lease.generation,
    permissionMode: turn.permissionMode,
    tainted: turn.tainted,
  });
}

/** A call's session as whoever is asked to approve the call needs it. */
export interface ConnectorTurnView {
  runtime: SessionRow["runtime"];
  /** Everyone who reads the session now. */
  readers: readonly string[];
  /** Null once the lease is over: then nobody decides anything for it. */
  turn: { tainted: boolean } | null;
}

/**
 * Who reads a waiting call's session, and whether its turn still runs (ADR-0117 §4), in the transaction of anyone who
 * reads the session; null for anyone else. It takes no lock and is no right to act: the call itself still resolves its
 * principal under the session's lock before it leaves.
 */
export async function connectorTurnView(
  tx: Tx,
  { perms }: Pick<Deps, "perms">,
  lease: ConnectorLease,
): Promise<ConnectorTurnView | null> {
  const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, lease.sessionId));
  if (!s) return null;
  const found = s.folderPreparationId ? null : await runningTurn(tx, s, lease);
  const byAgent = !!found && (s.startedByAgentId !== null || found.prompt.authorAgentId !== null);
  const sponsored = byAgent ? await promptSponsor(tx, perms, s, found.prompt) : null;
  const turn = found && (!byAgent || sponsored) ? { tainted: found.tainted || !!sponsored?.tainted } : null;
  return { runtime: s.runtime, readers: await mcpReaders(tx, perms, s), turn };
}

const serves = (capability: ConnectorBridgeCapability | undefined, s: SessionRow) =>
  !s.readOnly && !!capability?.runtimes.some((r) => r === s.runtime);

/**
 * The turn a steer joins, when its lease may outlive the steer (ADR-0117 §1): the turn's own author both wrote the text
 * and sent it. `resolveConnectorPrincipal` refuses the turn once anyone else's text is in it, whoever steered that.
 */
async function principalKeptBySteer(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  cmd: DeviceCommandRow,
  s: SessionRow,
  steerId: string,
): Promise<WorkPromptPrincipal | null> {
  const [steer] = await tx
    .select({ author: workPrompts.authorUserId, into: workPrompts.steeredInto })
    .from(workPrompts)
    .where(and(eq(workPrompts.id, steerId), eq(workPrompts.workSessionId, s.id)));
  if (!steer?.into || !s.connectorGeneration) return null;
  const lease = { sessionId: s.id, promptId: steer.into, generation: s.connectorGeneration };
  const turn = await resolveConnectorPrincipal(tx, deps, device, lease, true);
  const sentBy = PromptAuthority.safeParse(cmd.payload.promptAuthority).data?.controller;
  return turn?.authorUserId === steer.author && sentBy === steer.author ? turn : null;
}

/**
 * A fresh generation for one `prompt` command, with the principal that holds it. Null for any other command, a runtime
 * the device does not bridge, and a prompt that may not act; the last one also leaves the session without a generation.
 *
 * A steer gets no generation of its own: the author's own steer returns the running turn's principal with the
 * generation it already has, and any other steer clears that generation.
 */
export async function grantConnectorGeneration(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  cmd: DeviceCommandRow,
  capability: ConnectorBridgeCapability | undefined,
): Promise<WorkPromptPrincipal | null> {
  const promptId = Id.safeParse(cmd.payload.promptId);
  if (cmd.kind !== "prompt" || !promptId.success || !cmd.workSessionId || cmd.deviceId !== device.deviceId)
    return null;
  const s = await lockedSession(tx, deps, device, cmd.workSessionId);
  if (!s || !serves(capability, s)) return null;
  if (cmd.payload.delivery === "steer") {
    const kept = await principalKeptBySteer(tx, deps, device, cmd, s, promptId.data);
    if (!kept && s.connectorGeneration)
      await retireConnectorGeneration(tx, device, s.id, s.connectorGeneration);
    return kept;
  }
  const generation = randomUUID();
  await tx.update(workSessions).set({ connectorGeneration: generation }).where(eq(workSessions.id, s.id));
  const principal = await resolveConnectorPrincipal(
    tx,
    deps,
    device,
    { sessionId: s.id, promptId: promptId.data, generation },
    true,
  );
  if (!principal) await retireConnectorGeneration(tx, device, s.id, generation);
  return principal;
}

/**
 * Whose tools a `session.start` shows, so a runtime begins with the tools of the turn it is started for: the author of
 * the session's next prompt. The generation is random and not stored: only a prompt's own grant can call (ADR-0117 §1).
 */
export async function connectorStartPrincipal(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  cmd: DeviceCommandRow,
  capability: ConnectorBridgeCapability | undefined,
): Promise<WorkPromptPrincipal | null> {
  if (cmd.kind !== "session.start" || !cmd.workSessionId || cmd.deviceId !== device.deviceId) return null;
  const s = await lockedSession(tx, deps, device, cmd.workSessionId);
  if (!s || !serves(capability, s) || !(await deviceAndProjectLive(tx, device, s))) return null;
  const [next] = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        inArray(workPrompts.status, ["running", "dispatched", "queued"]),
        isNull(workPrompts.steeredInto),
      ),
    )
    .orderBy(asc(workPrompts.position), asc(workPrompts.id))
    .limit(1);
  if (!next) return null;
  return principalOf(tx, deps, device, s, next, {
    generation: randomUUID(),
    permissionMode: next.permissionMode ?? s.permissionMode,
    tainted: s.mcpTainted || !!s.taintedAt || next.tainted,
  });
}

/** Clears the generation only while it is still this one, so a closing socket never retires a newer grant. */
export async function retireConnectorGeneration(
  tx: Tx,
  device: DeviceRef,
  sessionId: string,
  generation: string,
): Promise<void> {
  if (device.organizationId !== tenantOf(tx).organizationId) return;
  await tx
    .update(workSessions)
    .set({ connectorGeneration: null })
    .where(
      and(
        eq(workSessions.id, sessionId),
        eq(workSessions.deviceId, device.deviceId),
        eq(workSessions.connectorGeneration, generation),
      ),
    );
}

/**
 * Marks the session as one that read outside content, as `retainMcpSources` does: `mcp_tainted`, and `tainted_at` too
 * when a bot started it. Throws when it cannot, so the caller's transaction, and the answer that waits for it, fail.
 * It does not ask whether the lease is still live: the service has answered already.
 */
export async function taintConnectorSession(
  tx: Tx,
  { service }: Pick<Deps, "service">,
  principal: WorkPromptPrincipal,
): Promise<void> {
  const s = await service.lock(tx, principal.workSessionId);
  if (!s || s.deviceId !== principal.deviceId) throw Error("Work Zone session not found");
  if (s.mcpTainted && (s.taintedAt || !s.startedByAgentId)) return;
  await tx
    .update(workSessions)
    .set({
      mcpTainted: true,
      ...(s.startedByAgentId && !s.taintedAt ? { taintedAt: sql`clock_timestamp()` } : {}),
    })
    .where(eq(workSessions.id, s.id));
}
