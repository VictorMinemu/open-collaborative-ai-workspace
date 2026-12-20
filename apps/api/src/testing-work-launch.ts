import { randomUUID } from "node:crypto";
import {
  type AiGrantLevel,
  type AiGrantSubject,
  Id,
  isAiChatKind,
  WorkLaunchReview,
  type WorkLaunchSource,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import type { TestClient } from "./testing";
import { type Fixture, ok } from "./testing-tool-approvals";
import { deviceBarrier } from "./testing-work-session-core";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  createTeamProject,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  settled,
  shareDevice,
} from "./testing-workzone";

/** Run real grant and send routes on either side of the synthetic tenant boundary. */
export async function launchChat(f: Fixture, foreign = false) {
  const owner = foreign ? f.eve : f.victor;
  const draft = await ok(owner.request("POST", "/api/v1/ai-chats/drafts", {}), 201);
  const conversationId = String(draft.id);
  const path = `/api/v1/ai-chats/${conversationId}`;
  return {
    source: { kind: "ai_chat", conversationId } as const,
    grant: async (subject: AiGrantSubject, level: AiGrantLevel) =>
      String((await ok(owner.request("POST", `${path}/grants`, { subject, level }), 201)).id),
    revoke: (id: string) => owner.request("DELETE", `${path}/grants/${id}`),
    send: async (as: TestClient, body: string) => {
      const result = await ok(
        as.request("POST", `${path}/messages`, {
          clientMessageId: randomUUID(),
          body,
          askAi: false,
          model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
        }),
        202,
      );
      return String(result.userMessage.id);
    },
  };
}

/** Model replies may retain a completed message after a stopped generation. Seed both facts explicitly. */
export async function launchAnswer(
  f: Fixture,
  conversationId: string,
  userMessageId: string,
  body: string,
  status: "completed" | "stopped",
  web = false,
) {
  const id = randomUUID();
  await f.su.query(
    `insert into app.messages(id, organization_id, conversation_id, seq, author_kind, status, body)
    select $1, $2, $3, coalesce(max(seq),0)+1, 'agent', 'completed', $4 from app.messages where conversation_id=$3`,
    [id, f.orgA, conversationId, body],
  );
  await f.su.query(
    `insert into app.ai_generations(organization_id,conversation_id,assistant_message_id,requester_user_id,
      backend,provider,model_id,instance_id,status,finished_at,web_used,user_message_id)
    values ($1,$2,$3,$4,'mock','mock','mock-1','fixture',$5,now(),$6,$7)`,
    [f.orgA, conversationId, id, f.victorId, status, web, userMessageId],
  );
  return id;
}

export async function launchEffects(f: Fixture) {
  const { rows } = await f.su.query(`select
    (select count(*) from app.messages) as messages,
    (select count(*) from app.message_cards) as cards,
    (select count(*) from app.approval_requests) as approvals,
    (select count(*) from app.work_sessions) as sessions,
    (select count(*) from app.work_prompts) as prompts,
    (select count(*) from app.device_commands where kind in ('session.start','prompt')) as commands,
    (select count(*) from app.ai_generations) as generations,
    (select count(*) from app.ai_usage_records) as usage`);
  return { ...rows[0], calls: f.stack.fake.requests().length };
}

/** A currently connected project with one required host and a wider team than the proposed audience. */
export async function launchProject(
  f: Fixture,
  kind: "desktop" | "service" = "desktop",
  accounts: { accountPool?: 1; claudeLoggedIn?: boolean } = {},
) {
  const host = await invite(f.stack, f.victor, `${randomUUID()}@example.test`, "Project host", "developer");
  const { deviceId, token } = await pairDevice(f.stack, host.client, "Team Mac");
  const { device, projectId } = await connectWithProject(
    f.stack,
    host.client,
    token,
    { localId: randomUUID(), name: "Team files" },
    { host: kind, claudeVersion: CLAUDE_CATALOG.runtimeVersion, ...accounts },
  );
  try {
    const { unitId } = await createTeamProject(f.stack, f.victor, {
      name: randomUUID(),
      members: [host.userId, f.victorId, f.luisId, f.samId, f.martaId].map((userId) => ({ userId })),
    });
    await linkRepo(f.stack, { organizationId: f.orgA, unitId, projectId, deviceId, linkedBy: host.userId });
    await f.su.query("update app.devices set runtime_catalog=$2::jsonb where id=$1", [
      deviceId,
      JSON.stringify([CLAUDE_CATALOG]),
    ]);
    if (kind === "desktop") await shareDevice(host.client, deviceId, f.victorId);
    else {
      const share = await host.client.request("PUT", `/api/v1/devices/${deviceId}/grants/unit/${unitId}`, {
        maxMode: "default",
      });
      if (share.status !== 200) throw new Error("Service unit grant failed");
    }
    await settled(f.stack, f.orgA);
    return { device, host, deviceId, projectId, unitId, token };
  } catch (error) {
    await device.close();
    throw error;
  }
}

/** Real reviewed starts and signed host transitions used by the two card
 * suites. Leave the source withdrawal to the case that first proved access. */
export function launchCardFixture(fixture: () => Fixture) {
  let world: Awaited<ReturnType<typeof launchProject>>;
  const base = "/api/v1/work-sessions";
  beforeAll(async () => {
    const f = fixture();
    world = await launchProject(f);
    await grantWorkHost(f.stack, world.host.client, {
      deviceId: world.deviceId,
      projectId: world.projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
  });
  afterAll(async () => {
    await world?.device.close();
  });

  async function launch(kind: WorkLaunchSource["kind"]) {
    const f = fixture(),
      { projectId, deviceId, host, device } = world;
    let source: WorkLaunchSource;
    let revoke: () => Promise<void>;
    if (isAiChatKind(kind)) {
      const chat = await launchChat(f);
      await chat.grant({ kind: "user", id: host.userId }, "view");
      const guest = await chat.grant({ kind: "user", id: f.samId }, "chat");
      await chat.grant({ kind: "user", id: f.luisId }, "view");
      await chat.send(f.sam, "Private source decision.");
      source = chat.source;
      revoke = async () => {
        expect((await chat.revoke(guest)).status).toBe(204);
      };
    } else {
      const conversationId = Id.parse(
        (
          await ok(
            f.victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
          )
        ).id,
      );
      const channel = `/api/v1/channels/${conversationId}`;
      for (const id of [host.userId, f.samId, f.luisId])
        await ok(f.victor.request("POST", `${channel}/members`, { kind: "user", id }));
      if (kind === "channel") {
        source = { kind, conversationId };
        revoke = async () => {
          await ok(f.victor.request("DELETE", `${channel}/members/user/${f.samId}`));
        };
      } else {
        const root = await ok(
          f.victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
            body: "The active root.",
          }),
        );
        const threadRootId = Id.parse(root.id);
        source = { kind, conversationId, threadRootId };
        revoke = async () => {
          await ok(f.victor.request("DELETE", `/api/v1/messages/${threadRootId}`));
        };
      }
    }
    const input = {
      operationId: randomUUID(),
      source,
      deviceId,
      projectId,
      runtime: "claude-code",
      settings: { model: "sonnet", permissionMode: "default" },
      task: "Review the private deployment plan",
      readerIds: [f.victorId, host.userId, f.samId],
    };
    const { reviewId, operationId, revision, fingerprint } = WorkLaunchReview.parse(
      await ok(f.victor.request("POST", `${base}/launch-review`, input)),
    );
    const body = { operationId, origin: { operationId, reviewId, revision, fingerprint, confirmed: true } };
    const start = () => f.victor.request("POST", base, body);
    const id = Id.parse((await ok(start())).id);
    const command = await device.command("session.start", id);
    const { rows } = await f.su.query(
      "select message_id,generation from app.work_launch_origins where work_session_id=$1 and organization_id=$2",
      [id, f.orgA],
    );
    expect(rows).toHaveLength(1);
    const messageId = Id.parse(rows[0].message_id),
      generation = Id.parse(rows[0].generation);
    return { source, id, messageId, generation, command, revoke, start };
  }
  type Launch = Awaited<ReturnType<typeof launch>>;
  async function run({ id, command }: Launch) {
    const f = fixture(),
      { device } = world;
    device.ack(command.id);
    device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
    device.event(id, { type: "session.state", status: "idle" });
    const frame = await device.command("prompt", id);
    device.ack(frame.id);
    const promptId = Id.parse(frame.payload.promptId);
    device.event(id, { type: "prompt.started", promptId });
    await deviceBarrier(device);
    await settled(f.stack, f.orgA);
    return promptId;
  }

  return { launch, run, world: () => world };
}
