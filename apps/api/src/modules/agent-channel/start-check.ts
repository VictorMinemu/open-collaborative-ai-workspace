import type { StartCheckReason } from "@ocw/contracts";
import { agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { PickJudge, StartJudge } from "../ai-chat";
import {
  checkDigest,
  earlierStartAnswer,
  type Pick,
  type PreparedStartCheck,
  type StartChecked,
} from "../approval";
import type { CellPrincipal } from "./auth";
import { type AgentTurnRow, cellAuditBase, liveTurn } from "./claim";

/**
 * ADR-0181: asks the separate model before a call that could start a Work Zone session (ADR-0202: or send a
 * WhatsApp) is claimed, because no transaction may stay open while a model answers. Nothing here decides: the call's own transaction proves everything
 * again and takes the answer only for the same message, action and input. Null = nothing to ask, or no such turn.
 *
 * ADR-0202: for a send (`kept`), one answer per message and action, kept in the audit this writes: a no stays a no on
 * every retry, on a twin card and after a restart, and a second ask after a clear one, or past the message's limits, is
 * `repeated` without asking (only the card decides). An ask without a usable answer settles nothing. Work Zone starts
 * ask as ADR-0181 has them.
 *
 * ADR-0202: unless the person's words reach only the chosen chat, a second question asks, at the same time, which chat of
 * a list the words mean. Only the server knows which number is the chosen chat: any other number, unclear or no answer
 * is `chat` (or `unchecked`), stored as the first question's answer is.
 */
export async function checkStart(
  core: Core,
  judge: StartJudge | undefined,
  p: {
    cell: CellPrincipal;
    body: { eventId: string; agentId: string };
    tool: string;
    /** ADR-0202: the audit action (a WhatsApp send has its own). */
    audit?: "work_zone.start_checked" | "whatsapp.send_checked";
    /** ADR-0202: who answers the second question about a send. */
    picker?: PickJudge | undefined;
  },
  prepare: (tx: Tx, turn: AgentTurnRow) => Promise<PreparedStartCheck | null>,
): Promise<StartChecked | null> {
  const { cell, body, tool } = p;
  const { organizationId } = cell;
  const userId = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [turn] = await tx
      .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, body.eventId));
    return turn?.agentId === body.agentId ? turn.userId : null;
  });
  if (!userId) return null;
  const prepared = await core.db.withTenant({ organizationId, userId }, async (tx) => {
    const turn = await liveTurn(tx, core, body);
    return turn && turn.userId === userId && turn.tools.includes(tool) ? prepare(tx, turn) : null;
  });
  if (!prepared) return null;
  const { messageId, actionHash, input } = prepared;
  const earlier = prepared.kept
    ? await core.db.withTenant({ organizationId, userId }, (tx) =>
        earlierStartAnswer(tx, messageId, actionHash),
      )
    : null;
  const ask = { organizationId, userId, messageId, actionHash };
  const answers = async (): Promise<readonly StartCheckReason[]> => {
    const [first, second] = await Promise.all([
      judge ? judge({ ...ask, input }) : UNCHECKED,
      prepared.pick ? picked(prepared.pick, p.picker, ask) : NONE,
    ]);
    return joined(first, second);
  };
  const reasons: readonly StartCheckReason[] = earlier ?? (await answers());
  // Ids, the answer and its reason codes only: never the words, the order or a name.
  await core.db.withTenant({ organizationId, userId }, (tx) =>
    core.audit.record(tx, {
      ...cellAuditBase(cell),
      action: p.audit ?? "work_zone.start_checked",
      actorKind: "agent",
      actorId: body.agentId,
      agentId: body.agentId,
      userId,
      resourceType: "agent",
      resourceId: body.agentId,
      result: reasons.length === 0 ? "success" : "denied",
      metadata: {
        eventId: body.eventId,
        messageId,
        actionHash,
        verdict:
          reasons.length === 0
            ? "clear"
            : reasons.includes("repeated")
              ? "repeated"
              : reasons.includes("unchecked")
                ? "unchecked"
                : "unclear",
        reasons,
      },
    }),
  );
  return {
    messageId,
    actionHash,
    inputSha256: input ? checkDigest(input, prepared.pick?.input) : "",
    reasons,
  };
}

const UNCHECKED: readonly StartCheckReason[] = ["unchecked"];
const NONE: readonly StartCheckReason[] = [];

/** The second question's answer as codes: nothing when it named the chosen chat, else `chat`, or `unchecked`. */
async function picked(
  pick: Pick,
  picker: PickJudge | undefined,
  ask: { organizationId: string; userId: string; messageId: string; actionHash: string },
): Promise<readonly StartCheckReason[]> {
  const answer = picker ? await picker({ ...ask, input: pick.input }) : null;
  if (answer === null) return ["unchecked"];
  return answer === pick.chosen ? [] : ["chat"];
}

/** Both answers as one: what either leaves open; `unchecked` only when nothing else is. */
function joined(
  first: readonly StartCheckReason[],
  second: readonly StartCheckReason[],
): readonly StartCheckReason[] {
  const open = [...new Set([...first, ...second])];
  const definite = open.filter((r) => r !== "unchecked");
  return definite.length ? definite : open;
}
