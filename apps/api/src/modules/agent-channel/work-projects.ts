import {
  AGENT_CHANNEL_WORK_PROJECT_PATHS,
  AgentChannelWorkProjectCreate,
  AgentChannelWorkProjectResponse,
  AgentChannelWorkProjectTargets,
  AgentChannelWorkProjectTargetsResponse,
  AgentChannelWorkProjectUpdate,
  BUILTIN_TOOLS,
  WORK_PROJECT_TOOL_FLAGS,
} from "@ocw/contracts";
import { agents, agentTurns, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { ProjectToolService } from "../work-session";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { isOneHumanDm } from "./memory-files";

type Tool = keyof typeof WORK_PROJECT_TOOL_FLAGS;
type Refusal = Extract<AgentChannelWorkProjectResponse, { refused: string }>;
async function run<T>(
  core: Core,
  cell: CellPrincipal,
  tool: Tool,
  input: AgentChannelWorkProjectTargets,
  fn: (tx: Tx, turn: AgentTurnRow) => Promise<T>,
): Promise<T | Refusal> {
  const metadata = { eventId: input.eventId };
  const unknown = () => notFound("No delivered turn of this bot has that id", "unknown_turn");
  const userId = await core.db.withTenant({ organizationId: cell.organizationId }, async (tx) => {
    const [t] = await tx
      .select({ userId: agentTurns.userId })
      .from(agentTurns)
      .where(and(eq(agentTurns.eventId, input.eventId), eq(agentTurns.agentId, input.agentId)));
    if (!t) await auditUnknownTurn(tx, core, { cell, tool, metadata, reason: "unknown_turn" });
    return t?.userId;
  });
  if (!userId) throw unknown();
  const result = await core.db.withTenant<T | Refusal | null>(
    { organizationId: cell.organizationId, userId },
    async (tx) => {
      await tx
        .select({ eventId: agentTurns.eventId })
        .from(agentTurns)
        .where(eq(agentTurns.eventId, input.eventId))
        .for("update");
      const turn = await liveTurn(tx, core, input);
      if (!turn || turn.userId !== userId || turn.doneAt || turn.replyMessageId) {
        await auditUnknownTurn(tx, core, { cell, tool, metadata, reason: "unknown_turn" });
        return null;
      }
      const [bot] = await tx.select().from(agents).where(eq(agents.id, input.agentId));
      const owner =
        bot?.ownerUserId === userId &&
        bot.scope === "personal" &&
        !bot.deletedAt &&
        bot.status === "ready" &&
        (await isOneHumanDm(tx, turn.conversationId, userId));
      const reason = !owner
        ? "not_owner_turn"
        : turn.tainted
          ? "outside_content"
          : !turn.tools.includes(tool)
            ? "not_in_turn"
            : null;
      const claim = await claimToolCall(tx, core, {
        cell,
        turn,
        tool,
        flags: WORK_PROJECT_TOOL_FLAGS[tool],
        sourceKind: "builtin",
        sourceId: null,
        web: false,
        target: null,
        metadata,
        reason,
      });
      if (!claim.allowed)
        return { refused: reason ?? (claim.reason === "tainted" ? "outside_content" : "cap_reached") };
      return fn(tx, turn);
    },
  );
  if (!result) throw unknown();
  return result;
}

export function registerWorkProjectToolRoutes(scope: App, core: Core, service: ProjectToolService) {
  const config = { authz: "cell" as const };
  const schema = { tags: ["agent-channel"], security: [{ cellToken: [] }] };
  scope.post(
    AGENT_CHANNEL_WORK_PROJECT_PATHS.targets,
    {
      config,
      schema: {
        ...schema,
        body: AgentChannelWorkProjectTargets,
        response: { 200: AgentChannelWorkProjectTargetsResponse },
      },
    },
    (req) =>
      run(core, cellOf(req), BUILTIN_TOOLS.workProjectTargets, req.body, (tx, turn) =>
        service.targets(tx, turn.userId),
      ),
  );
  scope.post(
    AGENT_CHANNEL_WORK_PROJECT_PATHS.create,
    {
      config,
      schema: {
        ...schema,
        body: AgentChannelWorkProjectCreate,
        response: { 200: AgentChannelWorkProjectResponse },
      },
    },
    (req) =>
      run(core, cellOf(req), BUILTIN_TOOLS.workProjectCreate, req.body, (tx, turn) =>
        service.propose(tx, turn, req.body),
      ),
  );
  scope.post(
    AGENT_CHANNEL_WORK_PROJECT_PATHS.update,
    {
      config,
      schema: {
        ...schema,
        body: AgentChannelWorkProjectUpdate,
        response: { 200: AgentChannelWorkProjectResponse },
      },
    },
    (req) =>
      run(core, cellOf(req), BUILTIN_TOOLS.workProjectUpdate, req.body, (tx, turn) =>
        service.propose(tx, turn, req.body),
      ),
  );
}
