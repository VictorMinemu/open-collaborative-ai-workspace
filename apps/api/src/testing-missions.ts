import { randomUUID } from "node:crypto";
import { type MissionPlan, MissionView } from "@ocw/contracts";
import type { TestClient } from "./testing";
import { ok, type Res } from "./testing-sandbox";
export function missionClient(
  who: TestClient,
  agentId: string,
  conversationId: string,
  rootMessageId: string | null = null,
) {
  const path = ({ id }: MissionView) => `/api/v1/missions/${id}`;
  const create = async () =>
    MissionView.parse(
      await ok(
        who.request("POST", `/api/v1/background/${agentId}/missions`, {
          requestId: randomUUID(),
          conversationId,
          rootMessageId,
          plan: exampleMission(),
        }) as Promise<Res>,
        201,
      ),
    );
  const decide = (d: MissionView, action = "accept") =>
    who.request("POST", `${path(d)}/decisions`, {
      action,
      expectedVersion: d.version,
      requestId: randomUUID(),
      actionHash: d.actionHash,
    }) as Promise<Res>;
  const accept = async (d: MissionView) => MissionView.parse(await ok(decide(d)));
  const detail = async (d: MissionView) =>
    MissionView.parse(await ok(who.request("GET", path(d)) as Promise<Res>));
  return { path, create, decide, accept, detail };
}
export function exampleMission(count = 3): MissionPlan {
  return {
    objective: "Prepare the release review",
    criteria: Array.from({ length: count }, (_, i) => ({ id: randomUUID(), label: `Check ${i + 1}` })),
    assumptions: ["Only approved sources"],
    steps: ["Read the release notes", "Verify each change"],
  };
}
