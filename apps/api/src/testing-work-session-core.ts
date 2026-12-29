import { randomUUID } from "node:crypto";
import {
  EventTypes,
  WORK_SESSION_GRAINS as G,
  Id,
  MeResponse,
  WorkPrompt,
  WorkSessionDetail,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { expect } from "vitest";
import { createPermissionService } from "./modules/organization";
import { sessionFacts } from "./modules/work-session";
import type { TestClient, TestStack } from "./testing";
import { subscribeTopic } from "./testing-ai";
import type { FakeDevice } from "./testing-device";
import { moveToNewOrganization } from "./testing-dictation";
import {
  connectWithProject,
  createTeamProject,
  invite,
  linkRepo,
  pairDevice,
  settled,
} from "./testing-workzone";

/** A drain receipt follows processing of all preceding frames on this same link. */
export async function deviceBarrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

type Action = (typeof G)[keyof typeof G];

/** Exercise the same named grants an administrator can create. No role or wildcard grants. */
export async function grantSessionActions(
  admin: TestClient,
  subject: string | { agentId: string },
  actions: readonly Action[],
  scopeUnitId?: string,
) {
  const granted = new Map<Action, string>();
  for (const permission of actions) {
    const rule = {
      subjectKind: typeof subject === "string" ? "user" : "agent",
      subjectId: typeof subject === "string" ? subject : subject.agentId,
      permission,
      effect: "allow",
      ...(scopeUnitId ? { scopeUnitId } : {}),
    };
    const response = await admin.request("POST", "/api/v1/permission-rules", rule);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject(rule);
    granted.set(permission, Id.parse(response.body!.id));
  }
  return granted;
}

/** The first positive decision must come from each named rule, with the
 * existing PROMPT role grant left in place. Read the audience freshly for
 * every decision, including after an exact grant has been revoked. */
export async function prepareSessionActions(
  stack: TestStack,
  admin: TestClient,
  member: TestClient,
  sessionId: string,
  actions: readonly Action[],
  shared?: { fileId: string; unitId: string },
) {
  const { user, organization } = MeResponse.parse((await member.request("GET", "/api/v1/me")).body);
  const principal = { kind: "user", userId: user.id } as const;
  const { session, prompts } = await sessionView(member, sessionId);
  const perms = createPermissionService(stack.built.core);
  if (shared) {
    expect(session.createdBy).not.toBe(user.id);
    expect(prompts.some((p) => p.attachments?.some((a) => a.id === shared.fileId))).toBe(true);
  }
  const allows = (action: Action, downloadRuleId: string | null) =>
    stack.built.core.db.withTenant({ organizationId: organization.id, userId: user.id }, async (tx) => {
      const source = shared
        ? await tx.execute(sql`
        select a.id from app.attachments a
        join app.work_prompts p on p.id=a.work_prompt_id and p.organization_id=a.organization_id
        join app.org_members m on m.organization_id=p.organization_id
        where a.id=${shared.fileId} and a.status='ready' and a.uploader_id<>${user.id}
          and p.work_session_id=${session.id} and m.user_id=${user.id} and m.deactivated_at is null
      `)
        : null;
      const resource = await sessionFacts(
        tx,
        user.id,
        session,
        undefined,
        shared && {
          fileId: shared.fileId,
          sessionFile: {
            sessionId,
            fileId: shared.fileId,
            principalKind: "user",
            principalId: user.id,
            activeMember: source?.rows.length === 1,
            access: "share",
            downloadRuleId,
          },
        },
      );
      return (await perms.decide(tx, principal, action, resource)).allowed;
    });
  // Queue and steer come with the right to prompt (ADR-0172). Every other action needs its rule.
  const carried = (action: Action) => action === G.QUEUE || action === G.STEER;
  for (const action of actions) {
    expect(await allows(action, null), action).toBe(action === G.PROMPT || carried(action));
    const issue = async () => {
      const rules = await grantSessionActions(admin, user.id, [action], shared?.unitId);
      const ruleId = rules.get(action)!;
      expect(await allows(action, ruleId), action).toBe(true);
      return ruleId;
    };
    const id = await issue();
    if (action === G.PROMPT) continue;
    // A previously valid rule ID must not keep the same request alive.
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${id}`)).status).toBe(200);
    expect(await allows(action, id), action).toBe(carried(action));
    if (carried(action)) {
      const denial = await admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: user.id,
        permission: action,
        effect: "deny",
        ...(shared && { scopeUnitId: shared.unitId }),
      });
      expect(denial.status).toBe(200);
      expect(await allows(action, id), action).toBe(false);
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${denial.body!.id}`)).status).toBe(200);
    }
    await issue();
  }
}

/** Send the identical HTTP input once under a temporary explicit denial and
 * once after restoring the member's access. A denied action must create no work. */
export async function afterPromptDenial<T extends { status: number }>(
  admin: TestClient,
  member: TestClient,
  sessionId: string,
  submit: () => Promise<T>,
) {
  const { user } = MeResponse.parse((await member.request("GET", "/api/v1/me")).body);
  const count = (await sessionView(member, sessionId)).prompts.length;
  const denial = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: user.id,
    permission: G.PROMPT,
    effect: "deny",
  });
  expect(denial.status).toBe(200);
  try {
    expect((await submit()).status).toBe(403);
    expect((await sessionView(member, sessionId)).prompts).toHaveLength(count);
  } finally {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${denial.body!.id}`)).status).toBe(200);
  }
  return submit();
}

/** Signed host and independent controllers on a project in the disposable stack.
 * The administrative connection is used only to move the outsider to a second tenant. */
export async function workSessionCore(
  stack: TestStack & { peer?: { baseUrl: string } },
  admin: TestClient,
  su: pg.Client,
  desktop: TestClient = admin,
) {
  const identity = MeResponse.parse((await desktop.request("GET", "/api/v1/me")).body);
  const organizationId = identity.organization.id;
  const host = { client: desktop, userId: identity.user.id };
  const person = (name: string) =>
    invite(stack, admin, `${name}-${randomUUID()}@example.test`, name, "developer");
  const requester = await person("Requester");
  const teammate = await person("Teammate");
  const denied = await person("Denied");
  const inactive = await person("Inactive");
  const sponsor = await person("Sponsor");
  const outsider = await person("Other");
  const foreignOrg = await moveToNewOrganization(su, outsider.userId, "standard");
  const { unitId } = await createTeamProject(stack, admin, {
    name: `Queue ${randomUUID()}`,
    members: [host, requester, teammate, inactive, sponsor],
  });
  expect((await admin.request("POST", `/api/v1/members/${inactive.userId}/deactivate`)).status).toBe(200);
  await grantSessionActions(
    admin,
    host.userId,
    [G.PROMPT, G.QUEUE, G.CANCEL, G.REORDER_QUEUE, G.DIFF_VIEW],
    unitId,
  );
  await grantSessionActions(admin, teammate.userId, [G.PROMPT, G.QUEUE], unitId);
  const { deviceId, token } = await pairDevice(stack, desktop, "Queue host");
  const { device, projectId } = await connectWithProject(
    stack,
    desktop,
    token,
    { localId: `lp_${randomUUID()}`, name: `Core ${randomUUID()}` },
    { steer: 1 },
  );
  try {
    await linkRepo(stack, { organizationId, unitId, projectId, deviceId, linkedBy: host.userId });
    await settled(stack, organizationId);
    const start = async () => {
      const response = await desktop.request("POST", "/api/v1/work-sessions", {
        projectId,
        visibility: { kind: "project" },
        title: "Core",
      });
      expect(response.status).toBe(200);
      const id = String(response.body!.id);
      const command = await device.command("session.start", id);
      return { id, command };
    };
    return {
      organizationId,
      foreignOrg,
      host,
      requester,
      teammate,
      denied,
      inactive,
      sponsor,
      outsider,
      unitId,
      deviceId,
      projectId,
      token,
      device,
      start,
    };
  } catch (error) {
    await device.close();
    throw error;
  }
}

export async function sessionView(client: TestClient, id: string) {
  const response = await client.request("GET", `/api/v1/work-sessions/${id}`);
  expect(response.status).toBe(200);
  return WorkSessionDetail.parse(response.body);
}

export async function submitPrompt(client: TestClient, id: string) {
  const response = await client.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
    body: randomUUID(),
  });
  expect(response.status).toBe(200);
  return String(response.body!.id);
}

/** Read committed effects through a separate app-role transaction. */
export async function coreEffects(stack: TestStack, organizationId: string, id: string) {
  return stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const commands = await tx.execute<{
      id: string;
      kind: string;
      prompt: string | null;
      status: string;
    }>(sql`
      select id, kind, payload->>'promptId' as prompt,status
      from app.device_commands where work_session_id=${id} and kind in ('session.start','prompt')
      order by created_at,id`);
    const actors = await tx.execute<{
      action: string;
      author: string;
      prompt: string;
      client: string;
      device: string;
      result: string;
    }>(sql`
      select action,actor_id as author,resource_id as prompt,client_kind as client,device_id as device,result
      from app.audit_events where session_id=${id} and action in ('work_prompt.queued','work_prompt.dispatched')
      order by occurred_at,id`);
    const usage = await tx.execute(
      sql`select id from app.ai_usage_records where work_session_id=${id} and kind='work_zone'`,
    );
    return { commands: commands.rows, actors: actors.rows, usage: usage.rows.length };
  });
}

/** Confirm one attributable completion in both the durable session and a fresh event replay. */
export async function expectSingleSessionTurn(
  stack: TestStack,
  viewer: TestClient,
  id: string,
  prompt: string,
  author: string,
) {
  const detail = await sessionView(viewer, id);
  expect(detail.prompts.map((p) => [p.id, p.authorUserId, p.status])).toEqual([
    [prompt, author, "completed"],
  ]);
  const sub = await subscribeTopic(stack.baseUrl, viewer, `ws:${id}`, 0);
  try {
    expect(sub.outcome).toBe("subscribed");
    const completed = () =>
      sub
        .durable(EventTypes.promptUpdated)
        .map((f) => WorkPrompt.parse(f.data))
        .filter((p) => p.status === "completed");
    await sub.waitFor(() => completed().length > 0);
    expect(completed().map((p) => [p.id, p.authorUserId])).toEqual([[prompt, author]]);
    const positions = sub.durable().map((f) => f.seq);
    expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
  } finally {
    sub.close();
  }
}
