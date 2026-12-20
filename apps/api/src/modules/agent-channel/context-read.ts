import {
  AgentChannelContextRead,
  AgentChannelContextReadResponse,
  CONTEXT_READ_FLAGS,
  CONTEXT_READ_REFUSAL_TEXT,
  CONTEXT_READ_TOOL_NAME,
  CONTEXT_READS_PER_TURN_MAX,
  type ContextReadRefusal,
} from "@ocw/contracts";
import { agentTurns, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { aboutContextFor, contextRefsFor, readChannelContext } from "../chat";
import { readSessionForPerson } from "../work-session";
import { type CellPrincipal, cellOf } from "./auth";
import { auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn, markSessionOutputRead } from "./claim";

const tool = CONTEXT_READ_TOOL_NAME;
const unknown = () => notFound("Turn not found", "unknown_turn");
async function read(
  tx: Tx,
  core: Core,
  cell: CellPrincipal,
  p: AgentChannelContextRead,
): Promise<AgentChannelContextReadResponse | null> {
  const { eventId, agentId, ref: refOrdinal, before } = p;
  // Stop, completion and two concurrent final reads must have a single ordering.
  const [locked] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.eventId, eventId),
        eq(agentTurns.agentId, agentId),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.doneAt),
      ),
    )
    .for("update");
  const turn = locked ? await liveTurn(tx, core, p) : null;
  if (!turn) {
    await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata: { eventId, agentId } });
    return null;
  }
  const claim = (reason: ContextReadRefusal | null) =>
    claimToolCall(tx, core, {
      cell,
      turn,
      tool,
      flags: CONTEXT_READ_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason,
      metadata: { refOrdinal },
      uncapped: true,
    });
  const refuse = async (code: ContextReadRefusal) => {
    await claim(code);
    return { ok: false as const, code, sentence: CONTEXT_READ_REFUSAL_TEXT[code] };
  };
  if (!turn.tools.includes(tool)) return refuse("context_ref_unknown");
  if (turn.contextReads >= CONTEXT_READS_PER_TURN_MAX) return refuse("context_read_limit");
  const target = (await contextRefsFor(tx, turn.messageId)).find(
    (t) => t.ordinal === refOrdinal && t.authorUserId === turn.userId,
  );
  if (!target) return refuse("context_ref_unknown");
  const page = target.workSessionId
    ? await readSessionForPerson(tx, core, { viewerId: turn.userId, sessionId: target.workSessionId, before })
    : await readChannelContext(tx, core, turn.userId, target, before);
  if (!page) return refuse("context_unreadable");
  const label = (await aboutContextFor(tx, core, turn.messageId, turn.userId)).find(
    (t) => t.ordinal === refOrdinal,
  )?.label;
  if (!label) return refuse("context_unreadable");
  const claimed = await claim(null);
  if (!claimed.allowed) return null;
  await tx
    .update(agentTurns)
    .set({ contextReads: sql`${agentTurns.contextReads}+1` })
    .where(eq(agentTurns.eventId, eventId));
  if (target.workSessionId) await markSessionOutputRead(tx, eventId);
  const { kind } = target;
  const { items, bytes } = page;
  await core.audit.record(tx, {
    ...cellAuditBase(cell),
    action: "agent.context.read",
    actorKind: "agent",
    actorId: agentId,
    agentId,
    userId: turn.userId,
    resourceType: "agent_turn",
    resourceId: eventId,
    result: "success",
    metadata: { turnEventId: eventId, kind, refOrdinal, items, bytes },
  });
  return { ok: true, kind, ...page, label, untrusted: true };
}

export function registerContextReadRoutes(app: App, core: Core) {
  app.post(
    "/context/read",
    {
      config: { authz: "cell" },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        body: AgentChannelContextRead,
        response: { 200: AgentChannelContextReadResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req),
        { organizationId } = cell;
      const { eventId, agentId } = req.body;
      const userId = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const [owner] = await tx
          .select({ userId: agentTurns.userId })
          .from(agentTurns)
          .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.agentId, agentId)));
        if (!owner)
          await auditUnknownTurn(tx, core, {
            cell,
            tool,
            reason: "unknown_turn",
            metadata: { eventId, agentId },
          });
        return owner?.userId;
      });
      if (!userId) throw unknown();
      const result = await core.db.withTenant({ organizationId, userId }, (tx) =>
        read(tx, core, cell, req.body),
      );
      if (!result) throw unknown();
      return result;
    },
  );
}
