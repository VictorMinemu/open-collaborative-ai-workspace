import {
  AutomationTargetKind,
  type CreateAutomationRequest,
  detectSensitive,
  type GrowthSuggestion,
  isCronSchedule,
} from "@ocw/contracts";
import { approvalRequests, automationDrafts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { type ApprovalKind, type ApprovalRow, actionHash } from "../approval";

export interface ReviewAutomation {
  agentId: string;
  ownerUserId: string;
  conversationId: string;
  suggestionId: string;
  draft: Extract<GrowthSuggestion, { action: "automation" }>["draft"];
}
export type ReviewOrigin = {
  agentId: string;
  userId: string;
  conversationId: string;
  eventId: null;
  messageId: null;
  suggestionId: string;
};
type Draft = typeof automationDrafts.$inferSelect;

export async function reviewAutomationSource(tx: Tx, core: Core, p: ReviewAutomation) {
  const { agentId, ownerUserId, suggestionId, conversationId, draft } = p;
  if (
    tenantOf(tx).userId !== ownerUserId ||
    draft.target.kind !== AutomationTargetKind.enum.dm ||
    detectSensitive(JSON.stringify(draft)).findings.length
  )
    return null;
  const binding = await core.growthGuard?.binding(
    tx,
    { action: "automation", ownerUserId, suggestionId, conversationId, draft },
    true,
  );
  if (!binding || binding.agentId !== agentId || binding.scopeId) return null;
  return {
    agentId,
    userId: ownerUserId,
    conversationId,
    eventId: null,
    messageId: null,
    suggestionId,
  } satisfies ReviewOrigin;
}

export async function automationReviewBinding(tx: Tx, core: Core, d: Draft, row: ApprovalRow, lock = false) {
  if (
    !d.growthSuggestionId ||
    d.eventId !== null ||
    d.targetKind !== AutomationTargetKind.enum.dm ||
    d.actionKind !== "agent_turn" ||
    d.scheduleKind !== "cron" ||
    d.threadRootMessageId ||
    d.conversationId ||
    !d.scheduleCron ||
    d.status !== "pending" ||
    d.runAsUserId !== row.requestedForUserId ||
    d.agentId !== row.requestedByAgentId ||
    d.runAsUserId !== tenantOf(tx).userId ||
    d.id !== row.resourceId ||
    !["approved", "pending"].includes(row.status)
  )
    return null;
  const binding = await core.growthGuard?.binding(
    tx,
    {
      action: "automation",
      ownerUserId: d.runAsUserId,
      suggestionId: d.growthSuggestionId,
      ...(row.cardMessageId ? { approvalRequestId: row.id } : {}),
      draft: {
        name: d.name,
        instructions: d.instructions,
        target: { kind: "dm" },
        schedule: { cron: d.scheduleCron, timeZone: d.timeZone, ...(d.endsOn ? { endsOn: d.endsOn } : {}) },
      },
    },
    lock,
  );
  return binding && binding.agentId === d.agentId && !binding.scopeId ? binding : null;
}

/** Edited forms may change the person's own schedule, name and instructions.
 * They may never convert a memory suggestion into another sender, recipient,
 * external trigger, tool grant or delegated action. */
export async function checkEditedAutomation(
  tx: Tx,
  core: Core,
  kind: ApprovalKind,
  row: ApprovalRow,
  edited: CreateAutomationRequest,
) {
  const [draft] = await tx.select().from(automationDrafts).where(eq(automationDrafts.id, row.resourceId));
  if (!draft) throw conflict("This proposal is no longer available", "proposal_gone");
  if (!draft.growthSuggestionId) return null;
  if (
    draft.agentId !== edited.agentId ||
    edited.target.kind !== AutomationTargetKind.enum.dm ||
    edited.trigger.kind !== "schedule" ||
    !isCronSchedule(edited.trigger.schedule) ||
    (edited.actionKind && edited.actionKind !== "agent_turn") ||
    edited.inbound ||
    edited.model ||
    edited.fanOut?.enabled ||
    edited.escalation?.length ||
    !(await automationReviewBinding(tx, core, draft, row, true)) ||
    !(await kind.canDecide(tx, draft.runAsUserId, row)) ||
    actionHash(row.kind, await kind.hashInput(tx, row)) !== row.actionHash
  )
    throw conflict("This proposal is no longer available", "proposal_gone");
  return draft.growthSuggestionId;
}

/** Stored messages and realtime contain no instructions. Expose a live, full
 * owner-only view through the platform card projection used by skill drafts. */
export function registerAutomationReviewView(core: Core, kind: ApprovalKind) {
  core.chatAgent.registerCardView("automation", {
    async viewsOf(tx, ids, viewerId) {
      const out = new Map<string, unknown>();
      if (!ids.length || tenantOf(tx).userId !== viewerId) return out;
      const rows = await tx
        .select({ a: approvalRequests })
        .from(approvalRequests)
        .innerJoin(automationDrafts, eq(automationDrafts.id, approvalRequests.resourceId))
        .where(
          and(
            eq(approvalRequests.kind, kind.kind),
            eq(approvalRequests.requestedForUserId, viewerId),
            inArray(approvalRequests.cardMessageId, ids),
            isNotNull(automationDrafts.growthSuggestionId),
          ),
        );
      for (const { a } of rows) {
        if (!a.cardMessageId || !(await kind.canDecide(tx, viewerId, a))) continue;
        const view = await kind.view(tx, a, viewerId);
        if (view.type === "automation_draft") out.set(a.cardMessageId, view);
      }
      return out;
    },
  });
}
