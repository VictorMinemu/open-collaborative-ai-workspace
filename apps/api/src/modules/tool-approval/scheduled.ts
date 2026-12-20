import { canonicalJson, type ScheduledToolChoices } from "@ocw/contracts";
import {
  type agentTurns,
  automationRuns,
  automations,
  automationToolConsents,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { badRequest } from "../../lib/errors";
import type { AuditService } from "../audit";
import { type CallAuthority, connectorAuthorities } from "./eligibility";
import { personalRulesFor } from "./personal";
import type { ApprovalSubject } from "./policies";
import { eligibleToolName } from "./risk";

type Schedule = typeof automations.$inferSelect;
type Choice = ScheduledToolChoices["tools"][number] & { binding: string };

/** Timekeeping and delivery counters change on a normal tick. Bind only the standing order and the
 * authority to execute it. Any edit without a fresh human selection separately clears the rows. */
function scheduleBinding(s: Schedule, binding: string): string {
  return sha256Hex(
    canonicalJson([
      "ocw-scheduled-tool-v1",
      binding,
      s.id,
      s.runAsUserId,
      s.agentId,
      s.name,
      s.instructions,
      s.triggerKind,
      s.scheduleKind,
      s.timeZone,
      s.scheduleCron,
      s.runOnceAt,
      s.endsOn,
      s.boardDateField,
      s.boardDateOffsetDays,
      s.actionKind,
      s.targetKind,
      s.conversationId,
      s.threadRootMessageId,
      s.boardColumnId,
      s.dmDelivery,
      s.maxRunsPerDay,
      s.modelProvider,
      s.modelId,
      s.fanOutEnabled,
      s.fanOutPerRun,
      s.fanOutPerDay,
      s.escalationTargets,
    ]),
  );
}

/** The caller supplies a fresh, permission-filtered offer, never an arbitrary name from the request. */
export async function scheduledChoices(
  tx: Tx,
  s: ApprovalSubject,
  offered: readonly string[],
): Promise<Choice[]> {
  const names = offered.filter(eligibleToolName);
  if (!names.length || tenantOf(tx).userId !== s.userId) return [];
  const personal = await personalRulesFor(tx, s, names);
  const authorities = await connectorAuthorities(tx, s, names, personal);
  return authorities.flatMap(({ tool, connector, authority }) =>
    authority.scheduled ? [{ tool, connector, binding: authority.binding }] : [],
  );
}

export async function replaceScheduledConsent(
  tx: Tx,
  audit: AuditService,
  s: Schedule,
  selected: readonly string[],
  choices: readonly Choice[],
): Promise<void> {
  if (
    tenantOf(tx).userId !== s.runAsUserId ||
    s.createdBy !== s.runAsUserId ||
    (selected.length && (s.actionKind !== "agent_turn" || s.triggerKind !== "schedule" || s.endedAt !== null))
  )
    throw badRequest("Only the owner can choose tools for an active schedule", "invalid_preapproval");
  const insert = selected.map((tool) => {
    const offered = choices.find((c) => c.tool === tool);
    if (!offered)
      throw badRequest("A selected tool is no longer available for this schedule", "invalid_preapproval");
    return {
      organizationId: s.organizationId,
      userId: s.runAsUserId,
      automationId: s.id,
      tool,
      binding: scheduleBinding(s, offered.binding),
    };
  });
  const prior = await tx
    .delete(automationToolConsents)
    .where(eq(automationToolConsents.automationId, s.id))
    .returning({ tool: automationToolConsents.tool });
  if (insert.length) await tx.insert(automationToolConsents).values(insert);
  if (prior.length || insert.length)
    await audit.record(tx, {
      action: "automation.tool_consent_changed",
      resourceType: "automation",
      resourceId: s.id,
      agentId: s.agentId,
      metadata: { tools: [...selected], previousCount: prior.length },
    });
}

export async function scheduledSelections(tx: Tx, ids: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const rows = await tx
    .select({ id: automationToolConsents.automationId, tool: automationToolConsents.tool })
    .from(automationToolConsents)
    .where(inArray(automationToolConsents.automationId, [...ids]))
    .orderBy(asc(automationToolConsents.tool));
  for (const row of rows) {
    const list = out.get(row.id) ?? [];
    list.push(row.tool);
    out.set(row.id, list);
  }
  return out;
}

export async function scheduledSelection(tx: Tx, t: typeof agentTurns.$inferSelect, tool: string) {
  if (t.originKind !== "automation" || !t.originRef || t.doneAt || t.stoppedAt) return null;
  const [row] = await tx
    .select({
      schedule: automations,
      binding: automationToolConsents.binding,
      tainted: automationRuns.tainted,
    })
    .from(automationToolConsents)
    .innerJoin(automations, eq(automations.id, automationToolConsents.automationId))
    .innerJoin(automationRuns, eq(automationRuns.automationId, automations.id))
    .where(
      and(
        eq(automationToolConsents.tool, tool),
        eq(automationToolConsents.userId, t.userId),
        eq(automations.id, t.originRef),
        eq(automations.agentId, t.agentId),
        eq(automations.runAsUserId, t.userId),
        eq(automations.createdBy, t.userId),
        eq(automations.actionKind, "agent_turn"),
        eq(automations.triggerKind, "schedule"),
        eq(automations.status, "active"),
        or(isNull(automations.endedAt), inArray(automations.endReason, ["once", "end_date"])),
        eq(automationRuns.agentEventId, t.eventId),
        eq(automationRuns.anchorMessageId, t.messageId),
        eq(automationRuns.status, "delivered"),
        inArray(automationRuns.trigger, ["schedule", "manual"]),
        isNull(automationRuns.inboundEventId),
        gte(automationRuns.createdAt, automationToolConsents.createdAt),
      ),
    )
    .limit(1)
    .for("share", { of: automations });
  return row ?? null;
}

export function mayUseScheduled(
  selection: Awaited<ReturnType<typeof scheduledSelection>>,
  a: CallAuthority,
): string | null {
  if (!selection || selection.tainted || a.outside || a.child || !a.connector?.scheduled) return null;
  return selection.binding === scheduleBinding(selection.schedule, a.connector.binding)
    ? selection.schedule.id
    : null;
}
