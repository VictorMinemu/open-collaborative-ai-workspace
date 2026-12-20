"use client";
import {
  MissionCreate,
  MissionDecision,
  MissionEdit,
  MissionList,
  type MissionPlan,
  MissionView,
} from "@ocw/contracts";
import { api } from "./api";
import { useBackgroundRead } from "./background-keys";
import { useBackgroundLive } from "./background-live";
import { changeProblem, retryableRequest, useBackgroundWrite } from "./background-write";
import { permalinkPath } from "./permalink";

const collection = (id: string) => `/api/v1/background/${encodeURIComponent(id)}/missions`;
const item = (id: string) => `/api/v1/missions/${encodeURIComponent(id)}`;
export const useMissions = (agentId: string, cursor: string | null, enabled = true) =>
  useBackgroundRead(
    agentId,
    "missions",
    cursor ? `page-${cursor}` : null,
    collection(agentId) + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""),
    MissionList,
    enabled,
  );
export function useMission(agentId: string, id: string | null) {
  return useBackgroundLive(
    useBackgroundRead(agentId, "missions", id ?? "disabled-detail", item(id ?? ""), MissionView, !!id),
  );
}

/** Repeated lines in a reviewed plan are legal. Reordering unrelated lines
 * should not replace every subsequent list entry. */
export function planLines(lines: readonly string[]) {
  const occurrences = new Map<string, number>();
  return lines.map((text) => {
    const count = (occurrences.get(text) ?? 0) + 1;
    occurrences.set(text, count);
    return { text, key: `${count}/${text}` };
  });
}
export function missionThreadHref(view: MissionView) {
  const conv = { id: view.conversationId, kind: view.conversationKind };
  if (view.taskMessageId) return permalinkPath(conv, view.taskMessageId, view.rootMessageId);
  if (view.rootMessageId) return permalinkPath(conv, view.rootMessageId);
  return `/chat/dm/${encodeURIComponent(view.conversationId)}`;
}

type Save = MissionEdit | MissionCreate;
export function missionRequest(
  plan: MissionPlan,
  target: Pick<MissionCreate, "conversationId" | "rootMessageId"> | Pick<MissionView, "version">,
  previous?: Save,
): Save {
  const input = { requestId: crypto.randomUUID(), plan };
  return retryableRequest(
    "version" in target
      ? MissionEdit.parse({ ...input, expectedVersion: target.version })
      : MissionCreate.parse({
          ...input,
          conversationId: target.conversationId,
          rootMessageId: target.rootMessageId,
        }),
    previous,
  );
}
export function missionDecision(
  view: MissionView,
  action: MissionDecision["action"],
  previous?: MissionDecision,
) {
  if (!view.requester || !view.canDecide || view.status !== "draft" || (view.occupied && action === "accept"))
    throw new Error("Mission unavailable");
  return retryableRequest(
    MissionDecision.parse({
      requestId: crypto.randomUUID(),
      actionHash: view.actionHash,
      expectedVersion: view.version,
      action,
    }),
    previous,
  );
}

type Change =
  | { kind: "plan"; id: string | null; body: Save }
  | { kind: "decision"; id: string; body: MissionDecision };
export const useMissionWrite = (agentId: string) =>
  useBackgroundWrite(agentId, "missions", async (input: Change) => {
    if (input.kind === "decision")
      return api.post(`${item(input.id)}/decisions`, {
        body: MissionDecision.parse(input.body),
        schema: MissionView,
      });
    return input.id
      ? api.patch(item(input.id), { body: MissionEdit.parse(input.body), schema: MissionView })
      : api.post(collection(agentId), { body: MissionCreate.parse(input.body), schema: MissionView });
  });
export function missionProblem(status: number, code?: string) {
  switch (code) {
    case "task_active":
      return "This conversation already has an active task. Review the plan again when it ends.";
    case "org_cap":
      return "The workspace has reached its running task limit.";
    case "mission_unavailable":
      return "This mission can’t start. Check the agent’s permissions and limits.";
    default:
      return changeProblem(status);
  }
}
