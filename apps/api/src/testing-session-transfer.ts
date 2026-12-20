import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, WORK_SESSION_GRAINS as G, Id, MeResponse } from "@ocw/contracts";
import type pg from "pg";
import { expect } from "vitest";
import type { TestClient } from "./testing";
import { grantSessionActions } from "./testing-work-session-core";
import { grantBotConsent } from "./testing-workzone";

/** Isolated route fixtures have no running cell. Seed the same associations its caller would persist.
 * Registration, channel membership, attachment publication, consent and permissions use the regular API.
 * The signed transport fixture has already closed its mock socket, so its simulated host keeps the
 * session idle for the duration of the HTTP handoff. No host process is involved. */
export async function sessionTransferOrigin(
  db: pg.Client,
  admin: TestClient,
  sessionId: string,
  conversationId: string,
  source: { files: string[] } | { messageId: string },
) {
  const { user, organization } = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body);
  const eventId = randomUUID();
  const username = `file${eventId.slice(0, 10).replaceAll("-", "")}`;
  const create = await admin.request("POST", "/api/v1/agents", {
    name: username,
    username,
    instructions: "Handle the attached sample.",
    modelProvider: "mock",
    modelId: "mock-1",
  });
  expect(create.status).toBe(200);
  const agentId = Id.parse(create.body!.id);
  await db.query("update app.agents set status='ready' where id=$1", [agentId]);
  expect(
    (
      await admin.request("POST", `/api/v1/channels/${conversationId}/members`, {
        kind: "agent",
        id: agentId,
      })
    ).status,
  ).toBe(200);
  const messageId =
    "messageId" in source
      ? source.messageId
      : Id.parse(
          (
            await admin.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
              body: "Files for this test",
              attachmentIds: source.files,
            })
          ).body?.id,
        );
  const actions = [G.FILES_VIEW, G.FILES_DOWNLOAD, G.FILES_REQUEST, G.FILES_SHARE] as const;
  const existing = await db.query(
    "select permission from app.permission_rules where organization_id=$1 and subject_kind='user' and subject_id=$2 and effect='allow'",
    [organization.id, user.id],
  );
  const permissions = new Set(existing.rows.map((r) => r.permission));
  await grantSessionActions(
    admin,
    user.id,
    actions.filter((a) => !permissions.has(a)),
  );
  await grantSessionActions(admin, { agentId }, [G.VIEW, G.PROMPT, ...actions]);
  const session = await db.query(
    "update app.work_sessions set started_by_agent_id=$1,status='idle' where id=$2 and organization_id=$3 and created_by=$4 returning device_id,project_id,runtime",
    [agentId, sessionId, organization.id, user.id],
  );
  expect(session.rowCount).toBe(1);
  const { device_id: deviceId, project_id: projectId, runtime } = session.rows[0];
  const profileId = randomUUID();
  await db.query(
    "insert into app.bot_work_zone_profiles(id,organization_id,agent_id,sponsor_user_id,device_id,runtime,updated_by) values ($1,$2,$3,$4,$5,$6,$4)",
    [profileId, organization.id, agentId, user.id, deviceId, runtime],
  );
  await db.query(
    "insert into app.bot_work_zone_profile_projects(organization_id,profile_id,device_id,project_id) values ($1,$2,$3,$4)",
    [organization.id, profileId, deviceId, projectId],
  );
  await grantBotConsent(admin, deviceId, agentId, { allowFullAccess: false });
  await db.query(
    `insert into app.agent_turns(event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind, message_id, tools)
    values ($1,$2,$3,$4,$5,'channel',$6,$7)`,
    [
      eventId,
      organization.id,
      agentId,
      user.id,
      conversationId,
      messageId,
      [BUILTIN_TOOLS.workSessionDownload, BUILTIN_TOOLS.workSessionUpload],
    ],
  );
  await db.query(
    `insert into app.bot_work_sessions(work_session_id,organization_id,agent_id,profile_id,sponsor_user_id,requester_user_id,
    origin_conversation_id,origin_message_id,origin_event_id) values($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
    [sessionId, organization.id, agentId, profileId, user.id, conversationId, messageId, eventId],
  );
  return { eventId, agentId, messageId };
}
