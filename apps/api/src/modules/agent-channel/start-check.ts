import { START_CHECK_LIMITS, type StartCheckReason } from "@ocw/contracts";
import { agentTurns, auditEvents, messages, type Tx } from "@ocw/db";
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { StartJudge } from "../ai-chat";
import { type PreparedStartCheck, type StartChecked, startInputDigest } from "../approval";
import type { CellPrincipal } from "./auth";
import { type AgentTurnRow, cellAuditBase, liveTurn } from "./claim";

/**
 * ADR-0181: asks the separate model before a call that could start a Work Zone session (ADR-0202: or send a
 * WhatsApp) is claimed, because no transaction may stay open while a model answers. Nothing here decides: the call's own transaction proves everything
 * again and takes the answer only for the same message, action and input. Null = nothing to ask, or no such turn.
 *
 * ADR-0202: one answer per message and action, kept in the audit it already writes. A no stays a no on every retry, on
 * a twin card of the same action and after a restart; any other second ask, or one past the message's limit, is
 * `repeated` without asking (only the card decides). Only a first ask without a usable answer is `unchecked`.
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
  const earlier = await core.db.withTenant({ organizationId, userId }, (tx) =>
    earlierAnswer(tx, messageId, actionHash),
  );
  const reasons =
    earlier ??
    (judge
      ? await judge({ organizationId, userId, messageId, actionHash, input })
      : (["unchecked"] as const));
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
  return { messageId, actionHash, inputSha256: input ? startInputDigest(input) : "", reasons };
}

const CHECK_ACTIONS = ["work_zone.start_checked", "whatsapp.send_checked"];
const REPEATED: readonly StartCheckReason[] = ["repeated"];

/**
 * What an earlier ask for this message already settled, from its audit (written in the person's organization, never
 * before the message): its no or doubt as it was; `repeated` for any other earlier ask of this action, or once the
 * message was asked about as many different actions as it may be. Null: ask the judge.
 */
async function earlierAnswer(
  tx: Tx,
  messageId: string,
  actionHash: string,
): Promise<readonly StartCheckReason[] | null> {
  const [message] = await tx
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.id, messageId));
  if (!message) return REPEATED;
  const checks = await tx
    .select({
      actionHash: sql<string>`${auditEvents.metadata}->>'actionHash'`,
      metadata: auditEvents.metadata,
    })
    .from(auditEvents)
    .where(
      and(
        gte(auditEvents.occurredAt, message.createdAt),
        inArray(auditEvents.action, CHECK_ACTIONS),
        sql`${auditEvents.metadata}->>'messageId' = ${messageId}`,
      ),
    )
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id));
  const first = checks.find((c) => c.actionHash === actionHash);
  if (first) {
    const said = (first.metadata as { reasons?: unknown }).reasons;
    const no = Array.isArray(said) ? (said as StartCheckReason[]) : [];
    return no.length > 0 && !no.includes("unchecked") && !no.includes("repeated") ? no : REPEATED;
  }
  // Different actions this message was asked about (what was not asked, it did not use up).
  const asked = new Set(
    checks
      .filter((c) => (c.metadata as { verdict?: unknown }).verdict !== "repeated")
      .map((c) => c.actionHash),
  );
  return asked.size >= START_CHECK_LIMITS.perMessage ? REPEATED : null;
}
