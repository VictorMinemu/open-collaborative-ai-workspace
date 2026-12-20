import { BUILTIN_TOOLS, isAiChatKind, WEB_RESEARCH_REFUSAL_SENTENCES } from "@ocw/contracts";
import { agents, agentTurns, type Tx } from "@ocw/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { currentTurn, isOrganizationHrAgent } from "../bot-capabilities";
import type { PermissionService } from "../organization";
import { liveTurn } from "./claim";
import { lockToolTask } from "./private-budget";

export function webOff() {
  return forbidden(WEB_RESEARCH_REFUSAL_SENTENCES.web_research_off, "web_research_off");
}
export const stoppedWebTurn = () => conflict("This turn was stopped.", "turn_stopped");
export const noWebTurn = () => forbidden("There is no active turn for this call.", "no_trigger");

export async function currentWebTurn(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  p: { agentId: string; eventId: string; userId: string; tool: string },
) {
  await lockToolTask(tx, p.eventId);
  const [row] = await tx
    .select({ done: agentTurns.doneAt, stopped: agentTurns.stoppedAt })
    .from(agentTurns)
    .innerJoin(agents, eq(agents.id, agentTurns.agentId))
    .where(
      and(
        eq(agentTurns.agentId, p.agentId),
        eq(agentTurns.eventId, p.eventId),
        eq(agentTurns.userId, p.userId),
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
        sql`${agentTurns.createdAt}>now()-interval '1 hour'`,
      ),
    )
    .for("update", { of: agentTurns });
  if (row?.stopped) return stoppedWebTurn();
  if (!row || row.done) return noWebTurn();
  if (core.env.OCW_WEB_RESEARCH === "off") return webOff();
  const turn = await liveTurn(tx, core, p);
  if (!turn || turn.userId !== p.userId) return noWebTurn();
  if (!turn.tools.includes(p.tool))
    return forbidden("This tool was not offered on this turn.", "not_in_turn");
  if (await isOrganizationHrAgent(tx, p.agentId)) return forbidden();
  const current = await currentTurn(
    tx,
    perms,
    {
      agentId: turn.agentId,
      humanUserId: turn.userId,
      conversationId: turn.conversationId,
      conversationKind: turn.conversationKind,
    },
    core.env,
    isAiChatKind(turn.conversationKind) ? await audienceOf(tx, turn.conversationId) : null,
  );
  const needed =
    p.tool === BUILTIN_TOOLS.ocwWebRead
      ? [BUILTIN_TOOLS.ocwWebRead]
      : p.tool === BUILTIN_TOOLS.ocwWebSearch
        ? [BUILTIN_TOOLS.ocwWebSearch]
        : [BUILTIN_TOOLS.ocwWebSearch, BUILTIN_TOOLS.ocwWebRead];
  if (
    (p.tool.startsWith("ocw_research_") && !current.longTasks) ||
    !needed.every((name) => current.tools.includes(name))
  )
    return new HttpError(403, "policy_changed", "Web access is no longer available on this turn.");
  return turn;
}
