import { createHash, randomUUID } from "node:crypto";
import { Id, INSTALLED_WORKSPACE_ORIGIN, MeResponse, workspaceViewerKey } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice, pairTestDevice } from "../../testing-device";
import { deviceBarrier, sessionView, workSessionCore } from "../../testing-work-session-core";
import { bindPromptOrigin, consumePromptOrigin } from "./index";

let stack: TestStack;
let su: pg.Client;
let workspace: Awaited<ReturnType<typeof workSessionCore>>;
let member: TestClient;
let pairing: Awaited<ReturnType<typeof pairTestDevice>>;
let origin: FakeDevice;
let sessionId: string;
let target: string;
const route = "/api/v1/work-prompt-origins";
const header = "x-ocw-prompt-origin";

async function openOrigin(offer = true, token = pairing.token) {
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    peer.send({
      type: "hello",
      protocolVersion: 1,
      resume: 1,
      ...(offer ? { promptOrigin: 1 } : {}),
      device: { name: "Typing desk", platform: "darwin", host: "desktop" },
      runtimes: [],
    });
    const welcome = await peer.next((f) => f.type === "welcome");
    peer.send({ type: "resume", sessions: [] });
    await peer.next((f) => f.type === "resume.ack");
    return { peer, negotiated: welcome.promptOrigin === 1 };
  } catch (error) {
    await peer.close();
    throw error;
  }
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  member = new TestClient(stack.baseUrl);
  const setup = await member.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Member",
    email: "member@example.test",
    password: "origin-local-fixture",
    orgName: "Local prompts",
  });
  expect(setup.status).toBe(200);
  workspace = await workSessionCore(stack, member, su);
  const started = await workspace.start();
  sessionId = started.id;
  target = `/api/v1/work-sessions/${sessionId}/prompts`;
  workspace.device.ack(started.command.id);
  workspace.device.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
  });
  workspace.device.event(sessionId, { type: "session.state", status: "idle" });
  await deviceBarrier(workspace.device);
  pairing = await pairTestDevice(stack, member, "Typing desk");
  origin = (await openOrigin()).peer;
}, 180_000);

afterAll(async () => {
  try {
    await Promise.all([workspace?.device.close(), origin?.close()]);
  } finally {
    try {
      await su?.end();
    } finally {
      await stack?.stop();
    }
  }
});

async function installed(user: TestClient) {
  const me = MeResponse.parse((await user.request("GET", "/api/v1/me")).body);
  return {
    origin: INSTALLED_WORKSPACE_ORIGIN,
    "x-ocw-client": "desktop",
    "x-ocw-workspace": "installed",
    "x-ocw-viewer": workspaceViewerKey({
      userId: me.user.id,
      organizationId: me.organization.id,
      sessionId: me.sessionId,
    }),
  };
}
const intent = () => ({ body: "Review the sample", operationId: randomUUID() });
const request = (body: ReturnType<typeof intent>) => ({
  method: "POST",
  target,
  operationId: body.operationId,
  deviceId: pairing.deviceId,
  generation: 1,
  digest: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
});
async function issue(body: ReturnType<typeof intent>) {
  const result = await member.request("POST", route, request(body), { headers: await installed(member) });
  expect(result.status).toBe(200);
  const challengeId = Id.parse(result.body?.challengeId);
  expect(result.body).toEqual({ challengeId, operationId: body.operationId, expiresAt: expect.any(Number) });
  return { challengeId, operationId: body.operationId };
}

async function confirm(ids: { challengeId: string; operationId: string }, accepted: boolean, peer = origin) {
  peer.send({ type: "prompt.origin.confirm", ...ids });
  const receipt = await peer.next((f) => f.type === "prompt.origin.receipt");
  expect(receipt).toEqual({ type: "prompt.origin.receipt", ...ids, accepted });
}
async function submit(body: ReturnType<typeof intent>, challengeId: string, client = member, path = target) {
  return client.request("POST", path, body, {
    headers: { ...(await installed(client)), [header]: challengeId },
  });
}

it("a device-bound challenge cannot identify another member’s request", async () => {
  expect(workspace.deviceId === pairing.deviceId).toBe(false);
  const body = intent();
  for (const person of [workspace.requester, workspace.outsider]) {
    const result = await person.client.request("POST", route, request(body), {
      headers: await installed(person.client),
    });
    expect(result.status).toBe(403);
    const reference = await issue(body);
    await confirm(reference, true);
    expect((await submit(body, reference.challengeId, person.client)).status).toBe(403);
  }
  expect((await sessionView(member, sessionId)).prompts).toHaveLength(0);
  expect(workspace.device.pending("prompt")).toHaveLength(0);
  expect(origin.pending("prompt")).toHaveLength(0);
}, 45_000);

it("binds one installed login, pairing generation, target, operation and canonical body", async () => {
  const second = new TestClient(stack.baseUrl);
  expect(
    (
      await second.request("POST", "/api/auth/sign-in/email", {
        email: "member@example.test",
        password: "origin-local-fixture",
      })
    ).status,
  ).toBe(200);
  const body = intent();
  const headers = await installed(member);
  expect((await member.request("POST", route, request(body))).status).toBe(403);
  expect((await member.request("POST", route, { ...request(body), generation: 2 }, { headers })).status).toBe(
    403,
  );
  for (const use of [
    (id: string) => submit(body, id, second),
    (id: string) => submit({ ...body, body: "Different plan" }, id),
    (id: string) => submit({ ...body, operationId: randomUUID() }, id),
    (id: string) => submit(body, id, member, `/api/v1/work-sessions/${randomUUID()}/prompts`),
  ]) {
    const ref = await issue(body);
    await confirm(ref, true);
    expect((await use(ref.challengeId)).status).toBe(403);
    expect((await submit(body, ref.challengeId)).status).toBe(403);
  }
  const ref = await issue(body);
  await confirm(ref, true);
  expect(
    (await member.request("POST", target, body, { headers: { [header]: ref.challengeId } })).status,
  ).toBe(403);
  expect(
    (
      await member.request("POST", route, request(body), {
        headers: { ...headers, [header]: ref.challengeId },
      })
    ).status,
  ).toBe(403);
  expect((await sessionView(member, sessionId)).prompts).toHaveLength(0);
});

it("does not confuse a second signed device, simultaneous receipt, or unanswered and expired challenge", async () => {
  const other = await pairTestDevice(stack, member, "Another desk");
  const { peer } = await openOrigin(true, other.token);
  try {
    const body = intent();
    const left = await issue(body);
    const right = await issue(intent());
    await confirm({ ...left, operationId: right.operationId }, false);
    await confirm(left, false);
    await confirm(right, false, peer);
    await confirm(right, false);
    expect((await submit(body, left.challengeId)).status).toBe(403);
    const expiring = await issue(body);
    expect((await submit(body, expiring.challengeId)).status).toBe(403);
    const redis = stack.built.core.bus.pub;
    const pending = `work-prompt-origin:pending:${expiring.challengeId}`;
    const raw = await redis.get(pending);
    expect(raw?.includes(body.body)).toBe(false);
    expect(raw?.includes(target)).toBe(false);
    expect(await redis.pExpire(pending, 0)).toBeTruthy();
    await confirm(expiring, false);
    const expired = await issue(body);
    await confirm(expired, true);
    expect(await redis.pExpire(`work-prompt-origin:confirmed:${expired.challengeId}`, 0)).toBeTruthy();
    expect((await submit(body, expired.challengeId)).status).toBe(403);
  } finally {
    await peer.close();
  }
});

async function bind(body: ReturnType<typeof intent>) {
  const ref = await issue(body);
  await confirm(ref, true);
  const core = stack.built.core;
  const auth = await core.identity.authenticate({ cookie: member.cookieHeader });
  if (!auth) throw new Error("Fixture login unavailable");
  const req = {
    auth,
    method: "POST",
    url: target,
    body,
    headers: { ...(await installed(member)), [header]: ref.challengeId },
  } as unknown as FastifyRequest;
  await bindPromptOrigin(core, req, auth);
  return () => core.db.withTenant(auth, (tx) => consumePromptOrigin(req, tx));
}

it("returns the typing device once inside the work transaction and rechecks the current socket", async () => {
  const used = await bind(intent());
  expect(await used()).toBe(pairing.deviceId);
  await expect(used()).rejects.toMatchObject({ statusCode: 403 });
  const core = stack.built.core;
  expect(
    await core.db.withTenant(
      { organizationId: workspace.organizationId, userId: workspace.host.userId },
      (tx) => consumePromptOrigin({ headers: {} } as FastifyRequest, tx),
    ),
  ).toBeNull();
  const late = await bind(intent());
  const body = intent();
  const before = await issue(body);
  await confirm(before, true);
  await origin.close();
  const old = await openOrigin(false);
  origin = old.peer;
  expect(old.negotiated).toBe(false);
  await expect(late()).rejects.toMatchObject({ statusCode: 403 });
  expect((await submit(body, before.challengeId)).status).toBe(403);
  await confirm(await issue(body), false);
  await origin.close();
  const fresh = await openOrigin();
  origin = fresh.peer;
  expect(fresh.negotiated).toBe(true);
});

it("a fresh reference for the same intent admits just one normal submit to the execution host", async () => {
  const body = intent();
  const ref = await issue(body);
  await confirm(ref, true);
  await confirm(ref, false);
  const audit = await su.query(
    "select actor_id, user_id, metadata from app.audit_events where device_id=$1 and action='device.prompt_origin_verified' and metadata->>'operationId'=$2",
    [pairing.deviceId, body.operationId],
  );
  expect(audit.rows).toEqual([
    {
      actor_id: pairing.deviceId,
      user_id: workspace.host.userId,
      metadata: { operationId: body.operationId },
    },
  ]);
  expect((await sessionView(member, sessionId)).prompts).toHaveLength(0);
  const replies = await Promise.all([
    submit(body, ref.challengeId),
    submit({ operationId: body.operationId, body: body.body }, ref.challengeId),
  ]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
  const issued = await workspace.device.command("prompt", sessionId);
  expect(issued.payload.promptId).toBe(replies.find((r) => r.status === 200)?.body?.id);
  workspace.device.ack(issued.id);
  expect((await sessionView(member, sessionId)).prompts).toHaveLength(1);
  expect(workspace.device.pending("prompt")).toHaveLength(0);
  expect(origin.pending("prompt")).toHaveLength(0);
});
