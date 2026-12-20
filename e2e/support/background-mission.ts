import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect } from "@playwright/test";
import { AgentMentionEvent, AgentTaskEvent } from "../../packages/contracts/src/agent-channel";
import {
  AgentChannelMissionProgressResponse,
  AgentChannelMissionProposeResponse,
  BackgroundTaskView,
  type MissionPlan,
  MissionView,
} from "../../packages/contracts/src/background-tasks";
import { AgentChannelTaskFinishResponse } from "../../packages/contracts/src/bot-tasks";
import { parsed } from "./background-work";
import { postAs } from "./chat";
import type { FakeCellPlugin } from "./fake-cell-plugin";

export const acceptance = (view: MissionView) => ({
  requestId: randomUUID(),
  action: "accept",
  expectedVersion: view.version,
  actionHash: view.actionHash,
});
export function missionPlan(count = 3): MissionPlan {
  return {
    objective: "Verify next week’s supplier review",
    assumptions: ["Use the current signed record in this thread."],
    steps: ["Read the signed record", "Check each detail with its source"],
    criteria: [
      "Confirm the recipient",
      "Confirm the quantity",
      "Check the delivery date",
      "Check the receiving team",
      "Verify the fallback contact",
    ]
      .slice(0, count)
      .map((label) => ({ id: randomUUID(), label })),
  };
}

export async function proposeMission(
  api: APIRequestContext,
  cell: FakeCellPlugin,
  bot: { id: string; username: string },
  conversationId: string,
  plan: MissionPlan,
) {
  const { id: rootMessageId } = await postAs(
    api,
    conversationId,
    "Signed supplier record for the next shipment.",
  );
  const { id: messageId } = await postAs(
    api,
    conversationId,
    `@${bot.username} prepare a verification plan.`,
    { threadRootId: rootMessageId },
  );
  const mention = await cell.waitFor(
    (e) =>
      e.type === "agent.mention.v1" && AgentMentionEvent.safeParse(e.data).data?.message.id === messageId,
    25000,
  );
  const { eventId, turn } = AgentMentionEvent.parse(mention.data);
  expect(turn?.tools).toContain("ocw_mission_propose");
  const command = { agentId: bot.id, eventId, requestId: randomUUID(), plan };
  const post = async () =>
    AgentChannelMissionProposeResponse.parse((await cell.request("POST", "/missions/propose", command)).body);
  const result = await post();
  if (!result.ok) throw new Error(`Proposal refused (${result.code})`);
  expect(await post()).toEqual(result);
  expect(
    (await cell.request("POST", `/turns/${eventId}/done`, { agentId: bot.id, outcome: "replied" })).status,
  ).toBeLessThan(300);
  const path = `/api/v1/missions/${result.missionId}`;
  const read = async () => parsed(await api.get(path), MissionView);
  const link = `/agent/${bot.id}/missions/${result.missionId}`;
  const draft = await read();
  expect(draft).toMatchObject({
    status: "draft",
    rootMessageId,
    requester: true,
    canDecide: true,
    taskId: null,
  });
  return { draft, path, link, read, rootMessageId, conversationId };
}

export async function controlMission(api: APIRequestContext, cell: FakeCellPlugin, accepted: MissionView) {
  const { taskId, agentId } = accepted;
  if (!taskId) throw new Error("No accepted task");
  const ev = await cell.waitFor(
    (e) => e.type === "agent.task.v1" && AgentTaskEvent.safeParse(e.data).data?.task.taskId === taskId,
    30000,
  );
  const turn = AgentTaskEvent.parse(ev.data);
  const origin = { eventId: turn.eventId, agentId };
  const path = `/api/v1/bot-tasks/${taskId}`;
  const task = async (reader = api) => parsed(await reader.get(`${path}/background`), BackgroundTaskView);
  let expectedVersion = accepted.version;
  const mark = async (index: number, id: string, version = "1") => {
    const criterion = accepted.plan.criteria[index];
    if (!criterion) throw new Error("Missing criterion");
    const result = AgentChannelMissionProgressResponse.parse(
      (
        await cell.request("POST", "/missions/progress", {
          ...origin,
          requestId: randomUUID(),
          expectedVersion,
          step: 2,
          criterionId: criterion.id,
          references: [{ kind: "message", id, version }],
        })
      ).body,
    );
    if (result.ok) expectedVersion = result.version;
    return result;
  };
  const finish = async () =>
    AgentChannelTaskFinishResponse.parse(
      (
        await cell.request("POST", "/tasks/finish", {
          ...origin,
          outcome: "done",
          summary: "All checks have current sources.",
        })
      ).body,
    );
  return { origin, turn, taskId, path, task, mark, finish };
}
