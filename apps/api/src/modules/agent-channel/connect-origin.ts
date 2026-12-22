import {
  BUILTIN_TOOLS,
  CONNECT_LIMITS,
  type ConnectLanguage,
  type ConnectorCallSurface,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, connectRequests, connectWorkCalls, type Tx, tenantOf } from "@ocw/db";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { AgentTurnRow } from "./claim";
import { type AnyConnectRequestRow, isSessionRequest } from "./connect-requests";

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
