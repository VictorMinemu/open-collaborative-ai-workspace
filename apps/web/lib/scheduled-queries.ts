"use client";

import {
  AutomationCancelResponse,
  EventTypes,
  ScheduledList,
  type ScheduledListQuery,
  topic,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { automationKeys } from "./automation-queries";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

/**
 * The Scheduled page's data (07.24 D-20, D-26; UI-SPEC § 7): one agent's reminders and scheduled tasks for the person,
 * Upcoming and Done (`GET /agents/:agentId/scheduled?tab=`), and Cancel (`POST /automations/:id/cancel`). The API decides
 * whose rows these are and who may cancel (owner only, T-0724-37-E); the browser only shows what it was told.
 */

export type ScheduledTab = ScheduledListQuery["tab"];

export const scheduledKeys = {
  all: ["scheduled"] as const,
  agent: (agentId: string) => ["scheduled", agentId] as const,
  tab: (agentId: string, tab: ScheduledTab) => ["scheduled", agentId, tab] as const,
};

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** One tab of an agent's Scheduled page. */
export function useScheduled(agentId: string, tab: ScheduledTab) {
  return useQuery({
    queryKey: scheduledKeys.tab(agentId, tab),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/agents/${encodeURIComponent(agentId)}/scheduled?tab=${tab}`, {
        schema: ScheduledList,
        signal,
      }),
    retry: noRetryOn4xx,
  });
}

/** Every Scheduled list (both tabs of every agent) and the automations views that show the same rows. */
export function invalidateScheduled(qc: QueryClient, automationId?: string): void {
  void qc.invalidateQueries({ queryKey: scheduledKeys.all });
  void qc.invalidateQueries({ queryKey: ["automations", "list"] });
  if (automationId) void qc.invalidateQueries({ queryKey: automationKeys.detail(automationId) });
}

/** 409 `automation_ended`: it had already ended (run, past its end day or cancelled elsewhere). */
export function isEndedError(err: unknown): boolean {
  return isApiError(err) && err.status === 409 && err.code === "automation_ended";
}

/**
 * Cancel (D-26): it ends now, stays listed under Done. Whatever the answer, the lists are read again: a stale cancel on
 * an item that had already ended (409 `automation_ended`, T-0724-37-T) refreshes the page instead of leaving it stale.
 */
export function useCancelAutomation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.post(`/api/v1/automations/${encodeURIComponent(id)}/cancel`, { schema: AutomationCancelResponse }),
    onSettled: (_res, _err, id) => invalidateScheduled(qc, id),
  });
}

/**
 * Rows stay current (UI-SPEC § 7.5 Live): `automation.updated` / `automation_run.updated` on the person's own `user:`
 * stream (ids only) — a run fired, a once ended, an edit, a pause or a cancel from another device or from the agent —
 * read the Scheduled lists again. Both `ev` and `eph` frames count, as for the automations list.
 */
export function useScheduledLive(): void {
  const qc = useQueryClient();
  const userId = useMe({ enabled: false }).data?.user.id ?? null;
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev" && frame.op !== "eph") return;
    if (frame.type !== EventTypes.automationUpdated && frame.type !== EventTypes.automationRunUpdated) return;
    void qc.invalidateQueries({ queryKey: scheduledKeys.all });
  });
}
