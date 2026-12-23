import { randomUUID } from "node:crypto";
import { type ConnectorBridgeCapability, OCW_MCP_PROTOCOL, WorkspaceMcpGrant } from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { eventually, type FakeDevice } from "./testing-device";
import {
  type Fixture,
  seedTurn,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "./testing-tool-approvals";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  createBotProfile,
  grantBotConsent,
  grantWorkHost,
  invite,
  pairDevice,
  setAudience,
  shareDevice,
  startSession,
} from "./testing-workzone";

export const fixtureMcp: import("@ocw/contracts").WorkspaceMcpCapability = {
  version: 1 as const,
  protocol: OCW_MCP_PROTOCOL,
  runtimes: ["claude-code" as const],
};
export function mcpFixture(
  shared?: () => Fixture,
  /** What the hello announces beside the workspace tools. Without a bridge it is a daemon from before 07.42. */
  hello: { connectorBridge?: ConnectorBridgeCapability } = {},
) {
  let f: Fixture;
  let token: string;
  let device: FakeDevice;
  let projectId: string, deviceId: string;
  let owner: Awaited<ReturnType<typeof invite>>;
  beforeAll(async () => {
    f = shared ? shared() : await startToolApprovalFixture();
    owner = await invite(f.stack, f.victor, "owner65@example.test", "Dev Owner", "developer");
    const paired = await pairDevice(f.stack, owner.client, "Private test service");
    deviceId = paired.deviceId;
    token = paired.token;
    ({ device, projectId } = await connectWithProject(
      f.stack,
      owner.client,
      paired.token,
      { localId: randomUUID(), name: "Synthetic workspace" },
      { host: "service", workspaceMcp: fixtureMcp, ...hello },
    ));
    await f.su.query("update app.devices set runtime_catalog=$2::jsonb where id=$1", [
      deviceId,
      JSON.stringify([CLAUDE_CATALOG]),
    ]);
    await shareDevice(owner.client, deviceId, f.samId);
    await shareDevice(owner.client, deviceId, f.victorId);
    await grantWorkHost(f.stack, owner.client, {
      deviceId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
  });
  afterAll(async () => {
    await device?.close();
    if (!shared) await stopToolApprovalFixture(f);
  });
  return () => {
    const ref = { deviceId, organizationId: f.orgA, ownerUserId: owner.userId };
    async function open(bot = false, visibility: "people" | "project" = "people") {
      const sessionId = await startSession(
        f.victor,
        device,
        projectId,
        visibility === "project" ? { visibility: { kind: "project" } } : {},
      );
      if (visibility === "people")
        await setAudience(f.victor, sessionId, { kind: "people", userIds: [f.samId] });
      const client = bot ? f.victor : f.sam;
      const prompt = await client.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Review this workspace",
      });
      expect(prompt.status).toBe(200);
      const promptId = prompt.body?.id;
      if (typeof promptId !== "string") throw Error("Missing prompt");
      const cmd = await device.command("prompt", sessionId);
      device.ack(cmd.id);
      device.event(sessionId, { type: "prompt.started", promptId });
      await eventually(
        async () =>
          (await f.su.query("select status from app.work_prompts where id=$1", [promptId])).rows[0]
            ?.status === "running",
      );
      const parsed = WorkspaceMcpGrant.safeParse(cmd.payload.workspaceMcp);
      if (!parsed.success) throw Error("Device received no workspace grant");
      return { sessionId, promptId, generation: parsed.data.generation };
    }
    async function sponsored() {
      const lease = await open(true),
        { sessionId, promptId } = lease;
      const turn = await seedTurn(f);
      await createBotProfile(f.victor, f.keeperId, {
        deviceId,
        projectIds: [projectId],
        runtime: "claude-code",
        defaultModel: "opus",
        allowedModels: [],
        defaultEffort: null,
        allowedEfforts: [],
        defaultContextWindow: null,
        allowedContextWindows: [],
        fastMode: "off",
        defaultMode: "default",
        maxMode: "default",
        worktree: true,
        maxConcurrent: 10,
        promptsPerHour: 120,
        wakesPerSessionDay: 20,
        actOnOutsideContent: false,
      });
      await grantBotConsent(owner.client, deviceId, f.keeperId, { allowFullAccess: false });
      await f.su.query("update app.work_sessions set started_by_agent_id=$2 where id=$1", [
        sessionId,
        f.keeperId,
      ]);
      await f.su.query("update app.work_prompts set author_agent_id=$2 where id=$1", [promptId, f.keeperId]);
      await f.su.query(
        `insert into app.bot_work_sessions(work_session_id,organization_id,agent_id,sponsor_user_id,requester_user_id,origin_conversation_id,origin_message_id,origin_event_id,profile_id)
    select $1,$2,$3,$4,$5,$6,$7,$8,id from app.bot_work_zone_profiles where organization_id=$2 and agent_id=$3`,
        [
          sessionId,
          f.orgA,
          f.keeperId,
          f.victorId,
          f.samId,
          turn.conversationId,
          turn.messageId,
          turn.eventId,
        ],
      );
      // The bot's own call that every real prompt of a bot comes from.
      const { rowCount } = await f.su.query(
        `insert into app.agent_tool_calls (id, organization_id, event_id, agent_id, user_id, tool, source_kind, decision)
         select operation_id, organization_id, $2, $3, $4, 'ocw_work_session_start', 'builtin', 'allowed'
           from app.work_prompts where id = $1`,
        [promptId, turn.eventId, f.keeperId, f.samId],
      );
      if (rowCount !== 1) throw Error("No tool call for the bot's prompt");
      return lease;
    }
    return { f, device, ref, owner, open, sponsored, projectId, token };
  };
}
