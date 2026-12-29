import {
  type AgentChannelConnect,
  BUILTIN_TOOLS,
  CONNECT_LIMITS,
  type ConnectLanguage,
  type ConnectorCallSurface,
  type ConnectRefusal,
} from "@ocw/contracts";
import {
  agentToolCalls,
  agentTurns,
  connectRequests,
  connectWorkCalls,
  devices,
  projects,
  type Tx,
  tenantOf,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, count, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { sessionFacts } from "../work-session";
import type { AgentTurnRow } from "./claim";
import { type ConnectUnderstood, keyInChat, understand } from "./connect-pipeline";
import { type AnyConnectRequestRow, isSessionRequest, loadAnyConnectRequest } from "./connect-requests";

/**
 * Phase 07.42-14 (ADR-0117 §6; D-04): what a connect request answers. The pipelines of `ocw_connect` and
 * `ocw_connections` read this one type, so a person's words meet the same decisions in a chat and in a Work Zone session.
 */

export interface BotTurnOrigin {
  kind: "bot_turn";
  turn: AgentTurnRow;
}

/** A prompt a person wrote in a Work Zone session. The request is the author's, whoever owns the session or the device. */
export interface WorkPromptOrigin {
  kind: "work_prompt";
  organizationId: string;
  authorUserId: string;
  workSessionId: string;
  promptId: string;
}

export type ConnectOrigin = BotTurnOrigin | WorkPromptOrigin;

/** Whose request it is: the turn's human, or the prompt's author. */
export const askerOf = (origin: ConnectOrigin): string =>
  origin.kind === "bot_turn" ? origin.turn.userId : origin.authorUserId;

/** What an idempotency key starts with: asking the same thing twice from here answers one card. */
export const originKeyOf = (origin: ConnectOrigin): string =>
  origin.kind === "bot_turn" ? origin.turn.eventId : origin.promptId;

export const surfaceOf = (origin: ConnectOrigin): Extract<ConnectorCallSurface, "bot_turn" | "work_zone"> =>
  origin.kind === "bot_turn" ? "bot_turn" : "work_zone";

/** The origin of a stored request, or null when its turn is gone or is not the transaction's user's. */
export async function originOfRequest(tx: Tx, request: AnyConnectRequestRow): Promise<ConnectOrigin | null> {
  const { userId } = tenantOf(tx);
  if (request.askerUserId !== userId) return null;
  if (isSessionRequest(request)) {
    const { organizationId, workSessionId, promptId } = request;
    return { kind: "work_prompt", organizationId, authorUserId: userId, workSessionId, promptId };
  }
  const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, request.turnEventId));
  return turn?.userId === userId ? { kind: "bot_turn", turn } : null;
}

/** Whether the transaction's user may read the session now. A session that is gone, or another tenant's, reads false. */
export async function readsSession(tx: Tx, perms: PermissionService, sessionId: string): Promise<boolean> {
  const { userId } = tenantOf(tx);
  const s = userId ? await sessionOf(tx, sessionId) : undefined;
  if (!userId || !s) return false;
  const facts = await sessionFacts(tx, userId, s);
  return (await perms.decide(tx, { kind: "user", userId }, "work_session.read", facts)).allowed;
}

/**
 * 07.42-19 (ADR-0117 §6): the transaction user's own request, to decide on it: a chat's as `loadConnectRequest` reads
 * it, a session's only while they may still read the session. Null for anything else, whatever the reason.
 *
 * It opens a decision. What only records how a decision already taken ended loads with `loadAnyConnectRequest`, so
 * losing the session in between never leaves a card pending.
 */
export async function loadDecidableRequest(
  tx: Tx,
  perms: PermissionService,
  requestId: string,
  opts: { lock?: boolean } = {},
): Promise<AnyConnectRequestRow | null> {
  const row = await loadAnyConnectRequest(tx, requestId, opts);
  if (row && isSessionRequest(row) && !(await readsSession(tx, perms, row.workSessionId))) return null;
  return row;
}

/** The language of a card nobody named one for: the person's newest connect request, on either surface, else English. */
export async function askerLanguage(tx: Tx, askerId: string): Promise<ConnectLanguage> {
  const [last] = await tx
    .select({ language: connectRequests.language })
    .from(connectRequests)
    .where(eq(connectRequests.askerUserId, askerId))
    .orderBy(desc(connectRequests.createdAt))
    .limit(1);
  return last?.language ?? "en";
}

// ---------------------------------------------------------------- the limits

/** The two calls that start a pipeline, by the name `connect_work_calls` keeps. */
export type ConnectTool = "connect" | "connections";

const LIMITS = {
  connect: { here: CONNECT_LIMITS.connectPerTurn, today: CONNECT_LIMITS.connectPerDay },
  connections: { here: CONNECT_LIMITS.connectionsPerTurn, today: CONNECT_LIMITS.connectionsPerDay },
} as const satisfies Record<ConnectTool, { here: number; today: number }>;

/** One person's calls of `tool` queue here, whichever surface they come from. */
export async function lockAskerCalls(tx: Tx, tool: ConnectTool, askerId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:${tool}:user:${askerId}`}))`);
}

/**
 * Whether one more call would pass a limit: this turn's or prompt's, or the person's over 24 hours. The day counts both
 * surfaces: a bot's allowed calls (`agent_tool_calls`) and the person's own from Work Zone (`connect_work_calls`). The
 * caller holds `lockAskerCalls`, so two calls that arrive together never both take the last one.
 */
export async function overConnectLimit(tx: Tx, origin: ConnectOrigin, tool: ConnectTool): Promise<boolean> {
  const limit = LIMITS[tool];
  const asker = askerOf(origin);
  const byBots = and(eq(agentToolCalls.tool, BUILTIN_TOOLS[tool]), eq(agentToolCalls.decision, "allowed"));
  const bots = async (where: ReturnType<typeof and>) =>
    (await tx.select({ n: count() }).from(agentToolCalls).where(and(byBots, where)))[0]?.n ?? 0;
  const work = async (where: ReturnType<typeof and>) =>
    (
      await tx
        .select({ n: count() })
        .from(connectWorkCalls)
        .where(and(eq(connectWorkCalls.tool, tool), eq(connectWorkCalls.userId, asker), where))
    )[0]?.n ?? 0;
  const here =
    origin.kind === "bot_turn"
      ? await bots(eq(agentToolCalls.eventId, origin.turn.eventId))
      : await work(eq(connectWorkCalls.promptId, origin.promptId));
  if (here >= limit.here) return true;
  const today =
    (await bots(
      and(eq(agentToolCalls.userId, asker), sql`${agentToolCalls.createdAt} > now() - interval '24 hours'`),
    )) + (await work(sql`${connectWorkCalls.createdAt} > now() - interval '24 hours'`));
  return today >= limit.today;
}

/** Counts one allowed call of a Work Zone prompt (a bot's is its claimed `agent_tool_calls` row). */
export async function countWorkCall(tx: Tx, origin: WorkPromptOrigin, tool: ConnectTool): Promise<void> {
  const { organizationId, authorUserId: userId, workSessionId, promptId } = origin;
  await tx.insert(connectWorkCalls).values({ organizationId, userId, workSessionId, promptId, tool });
}

// ---------------------------------------------------------------- the live prompt

export interface LiveWorkPrompt {
  deviceId: string;
  /** The session read outside content, by any connector, by the workspace bridge or in this turn's own text (R-05). */
  tainted: boolean;
}

/**
 * The prompt while it may start a request, or null: it is its session's one running turn, `authorUserId` wrote every
 * word of it, no bot wrote or proposed it nor started the session, and the author may still prompt there. Decided again
 * on every use, as `resolveConnectorPrincipal` does for a tool call. `lock` takes the session's row, which is what makes
 * the taint and the running turn hold until the caller's transaction ends.
 */
export async function liveWorkPrompt(
  tx: Tx,
  perms: PermissionService,
  origin: WorkPromptOrigin,
  opts: { lock?: boolean } = {},
): Promise<LiveWorkPrompt | null> {
  const { organizationId, userId } = tenantOf(tx);
  if (organizationId !== origin.organizationId || userId !== origin.authorUserId) return null;
  const s = await sessionOf(tx, origin.workSessionId, opts.lock);
  if (s?.status !== "running" || s.startedByAgentId || s.folderPreparationId) return null;
  const [host] = await tx
    .select({ id: devices.id })
    .from(devices)
    .innerJoin(projects, eq(projects.deviceId, devices.id))
    .where(
      and(
        eq(devices.id, s.deviceId),
        isNull(devices.revokedAt),
        eq(projects.id, s.projectId),
        isNull(projects.removedAt),
      ),
    );
  if (!host) return null;
  const inTurn = await tx
    .select()
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        or(
          inArray(workPrompts.status, ["running", "dispatched"]),
          eq(workPrompts.steeredInto, origin.promptId),
        ),
      ),
    );
  const prompt = inTurn.find((p) => p.id === origin.promptId);
  if (prompt?.status !== "running" || prompt.steeredInto || prompt.completedAt) return null;
  const allTheirs = inTurn.every(
    (p) =>
      (p.id === prompt.id || p.steeredInto === prompt.id) &&
      p.authorUserId === userId &&
      !p.authorAgentId &&
      !p.proposedByAgentId &&
      !p.sourceSessionId,
  );
  if (!allTheirs) return null;
  const facts = await sessionFacts(tx, userId, s);
  for (const grain of ["work_session.read", "work_session.prompt"] as const)
    if (!(await perms.decide(tx, { kind: "user", userId }, grain, facts)).allowed) return null;
  return { deviceId: s.deviceId, tainted: taintedSession(s) || inTurn.some((p) => p.tainted) };
}

/**
 * Whether the session of `origin` read outside content, under its row's lock: for a card that follows a person's tap,
 * which may come long after the prompt ended. A session that is gone reads as tainted.
 */
export async function lockSessionTaint(tx: Tx, origin: WorkPromptOrigin): Promise<boolean> {
  const s = await sessionOf(tx, origin.workSessionId, true);
  if (!s || taintedSession(s)) return true;
  const [prompt] = await tx
    .select({ tainted: workPrompts.tainted })
    .from(workPrompts)
    .where(and(eq(workPrompts.id, origin.promptId), eq(workPrompts.workSessionId, s.id)));
  return prompt?.tainted ?? true;
}

async function sessionOf(tx: Tx, sessionId: string, lock = false) {
  const query = tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
  const [s] = lock ? await query.for("update") : await query;
  return s;
}

const taintedSession = (s: Pick<typeof workSessions.$inferSelect, "mcpTainted" | "taintedAt">) =>
  s.mcpTainted || s.taintedAt !== null;

// ---------------------------------------------------------------- one call of a Work Zone prompt

/**
 * What both pipelines check before their own rights, in the chat's order, in the author's transaction: the live prompt,
 * a key typed as a name, the limits under the person's lock, then the prompt again and the session's taint under the
 * session's row lock. A prompt that may not act leaves no trace; any other refusal is audited. The caller counts the
 * call (`countWorkCall`) once it allows it.
 */
export async function enterWorkCall(
  tx: Tx,
  core: Pick<Core, "audit">,
  perms: PermissionService,
  p: {
    origin: WorkPromptOrigin;
    tool: ConnectTool;
    input: Pick<AgentChannelConnect, "service" | "account" | "for" | "workspace">;
    /** Whether the call asks for more than the author's own use, which outside content never does (R-05). */
    widens: (understood: ConnectUnderstood) => boolean;
    metadata?: Record<string, unknown>;
  },
): Promise<{ understood: ConnectUnderstood } & ({ refuse: ConnectRefusal } | { live: LiveWorkPrompt })> {
  const { origin, tool, input } = p;
  const language = await askerLanguage(tx, origin.authorUserId);
  const understood = understand({ ...input, language });
  const seen = await liveWorkPrompt(tx, perms, origin);
  if (!seen) return { understood, refuse: "not_in_turn" };
  const refuse = async (code: ConnectRefusal) => {
    const metadata = { ...p.metadata, outcome: code };
    await auditWorkCall(tx, core, origin, seen, { tool, requestId: null, denied: true, metadata });
    return { understood, refuse: code };
  };
  if (keyInChat(input, understood)) return refuse("key_in_chat");
  await lockAskerCalls(tx, tool, origin.authorUserId);
  if (await overConnectLimit(tx, origin, tool)) return refuse("limit_reached");
  const live = await liveWorkPrompt(tx, perms, origin, { lock: true });
  if (!live) return { understood, refuse: "not_in_turn" };
  if (live.tainted && p.widens(understood)) return refuse("outside_content");
  return { understood, live };
}

/** The audit of one call: the author as a person, the session and its device. Ids and codes only, never a word said. */
export async function auditWorkCall(
  tx: Tx,
  core: Pick<Core, "audit">,
  origin: WorkPromptOrigin,
  live: Pick<LiveWorkPrompt, "deviceId">,
  p: { tool: ConnectTool; requestId: string | null; denied: boolean; metadata: Record<string, unknown> },
): Promise<void> {
  const { authorUserId, promptId } = origin;
  await core.audit.record(tx, {
    action: p.tool === "connect" ? "connector.connect_requested" : "connector.connections_requested",
    actorKind: "user",
    actorId: authorUserId,
    userId: authorUserId,
    sessionId: origin.workSessionId,
    deviceId: live.deviceId,
    resourceType: "connect_request",
    resourceId: p.requestId ?? promptId,
    result: p.denied ? "denied" : "success",
    metadata: { ...p.metadata, promptId, requestId: p.requestId },
  });
}
