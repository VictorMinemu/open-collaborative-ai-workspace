import { randomUUID } from "node:crypto";
import { type AgentCard, AiChatSnapshot, WorkLaunchReview } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withoutTitles } from "../../testing-ai";
import { eventually } from "../../testing-device";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { createConversationAccess, isWorkCardNotice, postWorkCard, type WorkCardReader } from "../chat";
import { createModelGateway } from "../model-gateway";
import { createPermissionService } from "../organization";
import { createRunLoop } from "./run-loop";
import { createAiChatService } from "./service";
import { snapshotOf } from "./shares";

const fixture = keysFixture();
let world: Awaited<ReturnType<typeof launchProject>>;
beforeAll(async () => {
  world = await launchProject(fixture());
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});
const core = () => fixture().stack.built.core;
const run = <T>(action: (tx: Tx) => Promise<T>) =>
  core().db.withTenant(
    { organizationId: fixture().orgA, userId: fixture().victorId, clientKind: "web" },
    action,
  );

async function prepare() {
  const f = fixture(),
    chat = await launchChat(f);
  await chat.grant({ kind: "user", id: world.host.userId }, "view");
  await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  const original = await chat.send(f.sam, "Team question");
  const review = WorkLaunchReview.parse(
    await ok(
      f.victor.request("POST", "/api/v1/work-sessions/launch-review", {
        source: chat.source,
        operationId: randomUUID(),
        projectId: world.projectId,
        deviceId: world.deviceId,
        runtime: "claude-code",
        settings: { model: "sonnet", permissionMode: "default" },
        task: "Private task",
        readerIds: [f.victorId, world.host.userId, f.samId],
      }),
    ),
  );
  const commit = () =>
    run(async (tx) => {
      const {
        rows: [reservation],
      } = await tx.execute<{ session_id: string }>(sql`update app.work_launch_reviews set state='consumed'
     where id=${review.reviewId} and state='pending' returning session_id`);
      if (!reservation) throw new Error("Missing reserved test session");
      const sessionId = reservation.session_id,
        conversationId = randomUUID();
      await tx.execute(sql`insert into app.conversations(id,organization_id,kind,name)
     values (${conversationId},${f.orgA},'work_session','Private session')`);
      await tx.execute(sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,visibility,created_by)
    values(${sessionId},${f.orgA},${conversationId},${world.projectId},${world.deviceId},'Private session','owner',${f.victorId})`);
      const receipt = await postWorkCard(core(), tx, {
        kind: "launch",
        source: chat.source,
        reviewId: review.reviewId,
        operationId: review.operationId,
        sessionId,
      });
      return { ...receipt, sessionId };
    });
  return { chat, review, original, commit, chatId: chat.source.conversationId };
}

const request = (userId: string) =>
  ({
    auth: { userId, organizationId: fixture().orgA, sessionId: randomUUID(), clientKind: "web" },
  }) as unknown as FastifyRequest;

it("hydrates only the authorized system row with its stored identity and actual viewer", async () => {
  const f = fixture(),
    { chatId, original, commit } = await prepare();
  const before = await launchEffects(f);
  const binding = await commit();
  const after = await launchEffects(f);
  for (const key of ["cards", "generations", "usage", "calls", "commands", "prompts"] as const)
    expect(after[key]).toBe(before[key]);
  const observed: string[] = [];
  const card: AgentCard = {
    kind: "work_zone",
    title: "Private session",
    fields: [],
    actions: [],
    status: "running",
    version: 1,
    updatedAt: new Date().toISOString(),
    decision: null,
    platformOwned: true,
    workCard: {
      kind: "launch",
      sessionId: binding.sessionId,
      generation: binding.generation,
      initiatorId: f.victorId,
    },
  };
  const readWorkCard: WorkCardReader = async (tx, viewerId, message) => {
    expect(tenantOf(tx).userId).toBe(viewerId);
    expect(message).toMatchObject({
      id: binding.messageId,
      organizationId: f.orgA,
      conversationId: chatId,
      authorKind: "system",
      authorId: null,
      clientMessageId: null,
      sessionId: null,
      seq: binding.seq,
    });
    observed.push(viewerId);
    return viewerId === f.victorId ? card : null;
  };
  const gateway = createModelGateway(core()),
    runLoop = createRunLoop(core(), { gateway });
  const service = createAiChatService({
    core: core(),
    access: createConversationAccess(core()),
    perms: createPermissionService(core()),
    gateway,
    runLoop,
    readWorkCard,
  });
  try {
    const live = await service.page(request(f.victorId), chatId, { limit: 20 });
    const hidden = await service.snapshot(request(f.samId), chatId);
    expect(observed).toEqual([f.victorId, f.samId]);
    expect(live.messages.find((m) => m.id === binding.messageId)).toMatchObject({
      body: "Work Zone update",
      card,
    });
    expect(live.messages.find((m) => m.id === original)?.authorId).toBe(f.samId);
    expect(hidden.messages.find((m) => m.id === binding.messageId)).toMatchObject({
      body: "Work Zone update",
      authorKind: "system",
      authorId: null,
    });
    expect(hidden.messages.find((m) => m.id === binding.messageId)?.card).toBeUndefined();
    const path = `/api/v1/ai-chats/${chatId}`;
    const owner = AiChatSnapshot.parse(await ok(f.victor.request("GET", path)));
    expect(owner.messages.find((m) => m.id === binding.messageId)?.card?.workCard).toEqual({
      kind: "launch",
      sessionId: binding.sessionId,
      generation: binding.generation,
      initiatorId: f.victorId,
    });
    const neutral = await ok(f.luis.request("GET", path));
    const notice = AiChatSnapshot.parse(neutral).messages.find((m) => m.id === binding.messageId);
    expect(notice?.body).toBe("Work Zone update");
    expect(notice?.card).toBeUndefined();
    const exported = await run((tx) => snapshotOf(tx, chatId, gateway));
    expect(exported.messages).toHaveLength(1);
    for (const marker of [binding.sessionId, binding.generation, "Private task", "Private session"]) {
      expect(JSON.stringify([neutral, hidden, exported]).includes(marker)).toBe(false);
    }
  } finally {
    await runLoop.shutdown();
  }
});

it("keeps a launch out of the next model turn, preserves the actual asker and bills only the requested generation", async () => {
  const f = fixture(),
    { chatId, review, commit } = await prepare();
  const binding = await commit();
  const before = await launchEffects(f);
  const body = "Work Zone update";
  const answer = await ok(
    f.victor.request("POST", `/api/v1/ai-chats/${chatId}/messages`, {
      clientMessageId: randomUUID(),
      body,
      model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
    }),
    201,
  );
  expect(answer.generation.requesterUserId).toBe(f.victorId);
  await eventually(async () => {
    const { rows } = await f.su.query("select status from app.ai_generations where id=$1", [
      answer.generation.id,
    ]);
    return rows[0]?.status === "completed";
  }, 20_000);
  const records = await f.su.query(
    "select kind,requester_user_id from app.ai_usage_records where generation_id=$1",
    [answer.generation.id],
  );
  expect(records.rows.filter((r) => r.kind === "chat")).toEqual([
    { kind: "chat", requester_user_id: f.victorId },
  ]);
  expect(
    records.rows.every(
      (r) => (r.kind === "chat" || r.kind === "title") && r.requester_user_id === f.victorId,
    ),
  ).toBe(true);
  const after = await launchEffects(f);
  expect(Number(after.generations)).toBe(Number(before.generations) + 1);
  const calls = withoutTitles(f.stack.fake.requests("responses"));
  expect(calls).toHaveLength(1);
  const input = JSON.stringify(calls[0]!.body?.input);
  expect(input.includes("Team question")).toBe(true);
  expect(input.includes("<notice>")).toBe(true);
  expect(input.includes("<notice>Work Zone update</notice>")).toBe(false);
  expect(input.split(body)).toHaveLength(2);
  for (const marker of [binding.sessionId, binding.generation, review.task, review.reviewId])
    expect(input.includes(marker)).toBe(false);
}, 40_000);

it("distinguishes the fixed system notice from an access change and the same text written by a person", () => {
  const row = { authorKind: "system", authorId: null, deletedAt: null, body: "Work Zone update" } as const;
  const person = { ...row, authorKind: "user" as const, authorId: randomUUID() };
  const bot = { ...row, authorKind: "agent" as const };
  const access = { ...row, body: "A teammate joined." };
  const history = [row, person, bot, access];
  expect(history.filter((message) => !isWorkCardNotice(message))).toEqual([person, bot, access]);
});
