import { describe, expect, it } from "vitest";
import {
  AgentChannelWorkProjectCreate,
  AgentChannelWorkProjectTargets,
  AgentChannelWorkProjectUpdate,
  WORK_PROJECT_TOOL_NAMES,
} from "./index";

const id = "018fff30-0000-7000-b000-000000000001";
const turn = { eventId: id, agentId: id };
describe("owner project tools", () => {
  it("has three closed tools with no actor, filesystem location or permission mode", () => {
    expect(WORK_PROJECT_TOOL_NAMES).toHaveLength(3);
    expect(AgentChannelWorkProjectTargets.safeParse({ ...turn, userId: id }).success).toBe(false);
    const input = { ...turn, name: "Atlas", teamUnitId: id, deviceId: id, firstPrompt: "Inspect invoices" };
    expect(AgentChannelWorkProjectCreate.safeParse(input).success).toBe(true);
    for (const extra of [
      { mode: "bypass" },
      { path: "file" },
      { extraTeamUnitIds: Array(6).fill(id) },
      { firstPrompt: "   " },
    ]) {
      expect(AgentChannelWorkProjectCreate.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });
  it("does not mix folder and team updates", () => {
    const update = { ...turn, projectUnitId: id, action: "assign_team", teamUnitId: id };
    expect(AgentChannelWorkProjectUpdate.safeParse(update).success).toBe(true);
    expect(AgentChannelWorkProjectUpdate.safeParse({ ...update, folderProjectId: id }).success).toBe(false);
  });
});
