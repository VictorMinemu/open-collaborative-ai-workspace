import { randomUUID } from "node:crypto";
import { CHECKOUT_BUSY_MESSAGE, WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { grantSessionActions } from "../../testing-work-session-core";
import { fixtureMcp } from "../../testing-workspace-mcp";
import { grantWorkHost, invite, pairDevice, setAudience, shareDevice } from "../../testing-workzone";

import { createPermissionService } from "../organization";
import type { WorkSessionService } from "./service";
import { createWorkSession } from "./start";

let ownerId: string;
let storage: TestStorage;
let stack: TestStack;
let owner: TestClient;
let organizationId: string;
let handle: string;
let deviceId: string;
let peer: FakeDevice;
const projects: Array<{
  localId: string;
  name: string;
  gitRemote: null;
  defaultBranch: string;
  git: boolean;
}> = [];
const sessions = "/api/v1/work-sessions";

async function connect(checkout = true, token = handle, host?: "service") {
  const next = await FakeDevice.openPaired(stack.baseUrl, token);
  next.send({
    type: "hello",
    protocolVersion: 1,
    sessions: [],
    promptFiles: 1,
    ...(checkout ? { checkout: 1 } : {}),
    device: { name: "Checkout peer", platform: "linux", ...(host ? { host } : {}) },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
  });
  const welcome = await next.next(() => true);
  expect(welcome).toMatchObject({ type: "welcome", drain: 1 });
  expect(welcome.checkout).toBe(checkout ? 1 : undefined);
  return next;
}

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({ env: storage.env });
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    orgName: "Checkout decisions",
    email: "owner@example.test",
    password: "synthetic-only-password",
  });
  expect(setup.status).toBe(200);
  ownerId = (setup.body!.user as { id: string }).id;
  organizationId = (setup.body!.organization as { id: string }).id;
  await grantSessionActions(owner, ownerId, [G.QUEUE, G.FILES_VIEW, G.FILES_SHARE]);
  const paired = await pairDevice(stack, owner, "Checkout peer");
  handle = paired.token;
  deviceId = paired.deviceId;
  peer = await connect();
}, 180_000);

afterAll(async () => {
  await peer?.close();
  await stack?.stop();
  await storage?.stop();
});

async function barrier(device = peer) {
  const requestId = randomUUID();
  device.send({ type: "drain", requestId });
  expect(await device.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

async function project(git = true) {
  const name = `Project ${projects.length}`;
  projects.push({ localId: `lp_test_${projects.length}`, name, gitRemote: null, defaultBranch: "main", git });
  peer.send({ type: "projects.sync", projects });
  await peer.next((f) => f.type === "projects.ack");
  const result = await owner.request("GET", "/api/v1/projects");
  const rows = result.body!.projects as { id: string; name: string }[];
  return rows.find((row) => row.name === name)!.id;
}
async function create(projectId: string, options: Record<string, unknown> = {}) {
  const result = await owner.request("POST", sessions, {
    projectId,
    runtime: "claude-code",
    title: "Synthetic session",
    ...options,
  });
  expect(result.status).toBe(200);
  return result.body!.id as string;
}
async function start(options: Record<string, unknown> = {}) {
  const id = await create(await project(), options);
  const command = await peer.command("session.start", id);
  expect(command.payload.checkout).toBe(1);
  expect(command.payload).not.toHaveProperty("checkoutProjectId");
  return command;
}
function busy(commandId: string, committed = true) {
  peer.send({ type: "ack", commandId, ok: false, checkoutConflict: { reason: "checkout_busy", committed } });
}
async function state(id: string, tenant = organizationId) {
  return stack.built.core.db.withTenant({ organizationId: tenant, userId: null }, async (tx) => {
    const result = await tx.execute(sql`select s.status,s.checkout_conflict as conflict,s.worktree,
      s.last_local_seq::text as cursor, s.last_error as error,
      (select count(*)::int from app.device_commands c where c.work_session_id=s.id and c.kind='session.start') as starts,
      (select count(*)::int from app.device_commands c where c.work_session_id=s.id and c.kind='session.start' and c.status='failed' and c.error='checkout_busy') as refused,
      (select count(*)::int from app.device_commands c where c.work_session_id=s.id and c.kind='prompt') as dispatched,
      (select jsonb_agg(jsonb_build_object('id',p.id,'status',p.status,'file',a.id) order by p.position)
       from app.work_prompts p left join app.attachments a on a.work_prompt_id=p.id where p.work_session_id=s.id) as queue
      from app.work_sessions s where s.id=${id}`);
    return result.rows[0];
  });
}

async function enqueue(id: string, file = false) {
  const detail = await owner.request("GET", `${sessions}/${id}`);
  const conversationId = (detail.body!.session as { conversationId: string }).conversationId;
  const attachment = file
    ? await uploadAttachment(owner, conversationId, {
        name: "fixture.txt",
        type: "text/plain",
        bytes: Buffer.from("Synthetic input"),
      })
    : null;
  const response = await owner.request("POST", `${sessions}/${id}/prompts`, {
    body: "Queued work",
    attachmentIds: attachment ? [attachment] : [],
  });
  expect(response.status).toBe(200);
  return { id: response.body!.id, status: "queued", file: attachment };
}

describe("late physical checkout contention", () => {
  it("parks a single intent with ordered files across replay, stale events and reconnect", async () => {
    const cmd = await start();
    const queue = [await enqueue(cmd.sessionId, true), await enqueue(cmd.sessionId)];
    busy(randomUUID());
    await barrier();
    expect(await state(cmd.sessionId)).toMatchObject({ status: "provisioning", conflict: null, queue });
    busy(cmd.id);
    await barrier();
    const parked = await state(cmd.sessionId);
    expect(parked).toEqual({
      status: "provisioning",
      conflict: { startCommandId: cmd.id, choices: ["copy", "retry", "cancel"] },
      error: null,
      worktree: false,
      cursor: "0",
      starts: 1,
      refused: 1,
      dispatched: 0,
      queue,
    });
    expect(await state(cmd.sessionId, randomUUID())).toBeUndefined();
    busy(cmd.id, false);
    peer.ack(cmd.id);
    peer.event(cmd.sessionId, { type: "session.state", status: "idle" }, 1);
    await barrier();
    expect(await state(cmd.sessionId)).toEqual(parked);
    await peer.close();
    peer = await connect();
    await barrier();
    expect(await state(cmd.sessionId)).toEqual(parked);
    expect(peer.pending("session.start").filter((f) => f.sessionId === cmd.sessionId)).toHaveLength(0);
  });
  it("never treats an unnegotiated checkout observation as recovery authority", async () => {
    const legacy = await pairDevice(stack, owner, "Older peer");
    const link = await connect(false, legacy.token);
    try {
      const name = "Pre-extension project";
      link.send({
        type: "projects.sync",
        projects: [{ name, localId: "lp_older", gitRemote: null, defaultBranch: "main", git: true }],
      });
      await link.next((f) => f.type === "projects.ack");
      const listed = await owner.request("GET", "/api/v1/projects");
      const rows = listed.body!.projects as { id: string; name: string }[];
      const id = await create(rows.find((row) => row.name === name)!.id);
      const cmd = await link.command("session.start", id);
      link.send({
        type: "ack",
        commandId: cmd.id,
        ok: false,
        checkoutConflict: { reason: "checkout_busy", committed: true },
      });
      await barrier(link);
      expect(await state(id)).toMatchObject({ status: "provisioning", conflict: null, refused: 0 });
      link.ack(cmd.id, false, "checkout_busy");
      await barrier(link);
      expect(await state(id)).toMatchObject({ status: "failed", conflict: null, refused: 1 });
    } finally {
      await link.close();
    }
  });
  it("retains terminal failures for explicit worktrees and ordinary errors", async () => {
    const tree = await start({ worktree: true });
    busy(tree.id);
    await barrier();
    expect(await state(tree.sessionId)).toMatchObject({ status: "failed", conflict: null, refused: 1 });
    const other = await start();
    peer.ack(other.id, false, "checkout_busy");
    await barrier();
    expect(await state(other.sessionId)).toMatchObject({ status: "failed", conflict: null });
    busy(other.id);
    await barrier();
    expect(await state(other.sessionId)).toMatchObject({ status: "failed", conflict: null });
  });
});

const service = () => stack.built.deviceHub.sessionHandler as WorkSessionService;

/** What a person's Start on a proposal card runs (`work_zone.start`). */
async function propose(projectId: string, options: { firstPromptTainted?: true } = {}) {
  const proposerId = randomUUID();
  const { core, deviceHub: hub } = stack.built;
  const started = await core.db.withTenant({ organizationId, userId: ownerId }, async (tx) => {
    await tx.execute(sql`insert into app.agents (id,organization_id,name,username,instructions,model_provider,model_id,status,scope,owner_user_id)
      values (${proposerId},${organizationId},'Proposer',${`proposer-${proposerId.slice(0, 8)}`},'','mock','mock','ready','personal',${ownerId})`);
    return createWorkSession(
      tx,
      { core, perms: createPermissionService(core), svc: service(), hub },
      { organizationId, userId: ownerId, clientKind: null },
      { projectId, deviceId, runtime: "claude-code", prompt: "Proposed intent" },
      { proposedByAgentId: proposerId, approvalId: randomUUID(), ...options },
    );
  });
  if (!started.ok) throw new Error("Proposal setup failed");
  return started.session.id;
}
/** A proposal's session as earlier versions left it: failed on the bare code, never started, its prompt queued. */
async function stuck(projectId: string) {
  const id = await propose(projectId);
  peer.ack((await peer.command("session.start", id)).id, false, "checkout_busy");
  await barrier();
  await stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
    tx.execute(sql`update app.work_sessions set last_error='checkout_busy' where id=${id}`),
  );
  expect(await state(id)).toMatchObject({
    status: "failed",
    starts: 1,
    refused: 1,
    queue: [{ status: "queued" }],
  });
  return id;
}
async function taints(id: string) {
  return stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const { rows } = await tx.execute(
      sql`select tainted from app.work_prompts where work_session_id=${id} order by position`,
    );
    return rows.map((row) => row.tainted);
  });
}

type Offer = { attemptId: string; choices: string[] };
async function offer(id: string, client = owner) {
  const response = await client.request("GET", `${sessions}/${id}`);
  expect(response.status).toBe(200);
  return (response.body!.session as { checkoutConflict?: Offer }).checkoutConflict;
}
function decide(id: string, attemptId: string, choice: string, client = owner) {
  return client.request("POST", `${sessions}/${id}/checkout`, { attemptId, choice });
}
async function refusal(committed = true, file = false) {
  const cmd = await start();
  const queued = await enqueue(cmd.sessionId, file);
  busy(cmd.id, committed);
  await barrier();
  const decision = await offer(cmd.sessionId);
  expect(decision).toEqual({
    attemptId: expect.stringMatching(/^[a-f0-9]{64}$/),
    choices: committed ? ["copy", "retry", "cancel"] : ["retry", "cancel"],
  });
  return { id: cmd.sessionId, attemptId: decision!.attemptId, queued };
}
async function writer(committed = true, git = committed) {
  const projectId = await project(git);
  const id = await create(projectId, { visibility: { kind: "owner" } });
  const cmd = await peer.command("session.start", id);
  peer.event(
    id,
    {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: "fixture",
      startCommandId: cmd.id,
      checkout: committed
        ? { kind: "commit", baseSha: "b".repeat(40) }
        : git
          ? { kind: "unborn" }
          : { kind: "non_git" },
    },
    1,
  );
  peer.ack(cmd.id);
  await barrier();
  expect(await state(id)).toMatchObject({ status: "idle", cursor: "1" });
  return { projectId, id };
}
async function known(projectId: string, client = owner) {
  const result = await client.request("POST", sessions, {
    projectId,
    title: "Parked session",
    prompt: "Keep this intent",
  });
  expect(result.status).toBe(200);
  const session = result.body as { id: string; checkoutConflict?: Offer };
  expect(session.checkoutConflict?.attemptId).toMatch(/^[a-f0-9]{64}$/);
  expect(await offer(session.id, client)).toEqual(session.checkoutConflict);
  expect(await state(session.id)).toMatchObject({
    starts: 1,
    refused: 1,
    dispatched: 0,
    status: "provisioning",
    worktree: false,
    queue: [{ status: "queued", file: null }],
  });
  const unsent = await stack.built.core.db.withTenant(
    { organizationId, userId: null },
    async (tx) =>
      (
        await tx.execute(
          sql`select status,error,sent_at from app.device_commands where work_session_id=${session.id} and kind='session.start'`,
        )
      ).rows,
  );
  expect(unsent).toEqual([{ status: "failed", error: "checkout_busy", sent_at: null }]);
  await barrier();
  expect(peer.pending("session.start").filter((f) => f.sessionId === session.id)).toHaveLength(0);
  return { id: session.id, ...session.checkoutConflict! };
}
describe("one checkout decision per original requester", () => {
  it("resumes exactly once on a separate copy and sends the same ordered prompt and upload", async () => {
    const { id, attemptId, queued } = await refusal(true, true);
    const next = await enqueue(id);
    expect((await decide(id, "f".repeat(64), "copy")).status).toBe(409);
    const results = await Promise.all([decide(id, attemptId, "copy"), decide(id, attemptId, "copy")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const cmd = await peer.command("session.start", id);
    expect(cmd.payload).toMatchObject({ checkout: 1, worktree: true });
    expect(cmd.payload).not.toHaveProperty("resumeRuntimeSessionId");
    expect(await offer(id)).toBeUndefined();
    expect(await state(id)).toMatchObject({
      starts: 2,
      dispatched: 0,
      conflict: null,
      worktree: true,
      queue: [queued, next],
    });
    peer.ack(cmd.id);
    const turn = await peer.command("prompt", id);
    expect(turn.payload).toMatchObject({ promptId: queued.id, files: [{ transferId: expect.any(String) }] });
    await barrier();
    expect(await state(id)).toMatchObject({
      starts: 2,
      dispatched: 1,
      queue: [{ ...queued, status: "dispatched" }, next],
    });
    const audits = await stack.built.core.db.withTenant(
      { organizationId, userId: null },
      async (tx) =>
        (
          await tx.execute(
            sql`select metadata from app.audit_events where session_id=${id} and action='work_session.checkout_decided'`,
          )
        ).rows,
    );
    expect(audits).toEqual([{ metadata: { choice: "copy" } }]);
  });

  it("keeps a busy checkout with its requester until the pending choice is resolved", async () => {
    await peer.close();
    peer = await connect(true, handle, "service");
    try {
      const member = await invite(stack, owner, "takeover@example.test", "Teammate", "developer");
      await grantSessionActions(owner, member.userId, [G.QUEUE]);
      await shareDevice(owner, deviceId, member.userId);
      const cmd = await start();
      const id = cmd.sessionId;
      await setAudience(owner, id, { kind: "people", userIds: [member.userId] });
      const route = `${sessions}/${id}`;
      const assignment = `${route}/assign`;
      const check = () => member.client.request("GET", assignment);
      expect((await check()).body).toMatchObject({ allowed: true, reason: null });
      busy(cmd.id);
      await barrier();
      const pending = await offer(id);
      expect(pending?.choices).toEqual(["copy", "retry", "cancel"]);
      const before = await state(id);
      const denied = { allowed: false, reason: "not_allowed" };
      const detail = await member.client.request("GET", route);
      expect(detail.body?.assign).toEqual(denied);
      expect((await check()).body).toMatchObject(denied);
      expect(await member.client.request("POST", assignment)).toMatchObject({
        status: 403,
        body: { error: { code: "not_allowed" } },
      });
      expect(await state(id)).toEqual(before);
      expect(await offer(id)).toEqual(pending);
      expect((await decide(id, pending!.attemptId, "copy")).status).toBe(200);
      const copy = await peer.command("session.start", id);
      expect(copy.payload).toMatchObject({ checkout: 1, worktree: true });
      expect((await check()).body).toMatchObject({ allowed: true });
    } finally {
      await peer.close();
      peer = await connect();
    }
  });

  it("offers a verified busy project before dispatch and only to its requester", async () => {
    const active = await writer();
    const member = await invite(stack, owner, "member@example.test", "Member", "developer");
    await shareDevice(owner, deviceId, member.userId);
    await grantWorkHost(stack, owner, {
      deviceId,
      projectId: active.projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
    const pending = await known(active.projectId, member.client);
    expect(pending.choices).toEqual(["copy", "retry", "cancel"]);
    expect(await offer(pending.id)).toBeUndefined();
    expect((await decide(pending.id, pending.attemptId, "copy")).status).toBe(404);
    const listing = await member.client.request("GET", sessions);
    expect(JSON.stringify(listing.body)).not.toContain(pending.attemptId);
    const snapshot = await stack.built.core.db.withTenant(
      { organizationId, userId: null },
      async (tx) =>
        (
          await tx.execute(
            sql`select count(*)::int as n from app.stream_events where payload::text like ${`%${pending.attemptId}%`}`,
          )
        ).rows,
    );
    expect(snapshot).toEqual([{ n: 0 }]);
    expect((await decide(pending.id, pending.attemptId, "retry", member.client)).status).toBe(409);
    expect(await state(pending.id)).toMatchObject({ starts: 1, refused: 1 });
    expect((await decide(pending.id, pending.attemptId, "copy", member.client)).status).toBe(200);
    const copy = await peer.command("session.start", pending.id);
    expect(copy.payload).toMatchObject({ checkout: 1, worktree: true });
    expect(await state(active.id)).toMatchObject({ status: "idle", starts: 1 });
  });

  it("refuses copies without a committed base, waits for the original writer and retries in place", async () => {
    const active = await writer(false, true);
    const pending = await known(active.projectId);
    expect(pending.choices).toEqual(["retry", "cancel"]);
    expect((await decide(pending.id, pending.attemptId, "copy")).status).toBe(409);
    expect((await decide(pending.id, pending.attemptId, "retry")).status).toBe(409);
    peer.event(active.id, { type: "session.state", status: "completed" }, 2);
    await barrier();
    expect((await decide(pending.id, pending.attemptId, "retry")).status).toBe(200);
    const retry = await peer.command("session.start", pending.id);
    expect(retry.payload).toMatchObject({ checkout: 1 });
    expect(retry.payload.worktree).not.toBe(true);
    busy(retry.id, false);
    await barrier();
    const fresh = await offer(pending.id);
    expect(fresh?.choices).toEqual(["retry", "cancel"]);
    expect(fresh?.attemptId).not.toBe(pending.attemptId);
    expect((await decide(pending.id, pending.attemptId, "cancel")).status).toBe(409);
    expect((await decide(pending.id, fresh!.attemptId, "cancel")).status).toBe(200);
    expect(await state(pending.id)).toMatchObject({
      status: "completed",
      conflict: null,
      starts: 2,
      refused: 2,
      queue: [{ status: "cancelled" }],
    });
  });

  it("does not promote an unknown or uncommitted late refusal", async () => {
    const { id, attemptId, queued } = await refusal(false);
    expect((await decide(id, attemptId, "copy")).status).toBe(409);
    expect((await decide(id, attemptId, "unexpected")).status).toBe(400);
    const malformed = await owner.request("POST", `${sessions}/${id}/checkout`, {
      attemptId,
      choice: "retry",
      worktree: true,
    });
    expect(malformed.status).toBe(400);
    expect((await decide(id, attemptId, "cancel")).status).toBe(200);
    expect((await decide(id, attemptId, "cancel")).status).toBe(409);
    expect(await state(id)).toMatchObject({
      status: "completed",
      starts: 1,
      queue: [{ ...queued, status: "cancelled" }],
    });
  });

  // ADR-0154: a person pressed Start on the proposal, so the session is theirs like any other they start.
  it("gives a person's Start on a proposal the same choice after a late refusal, and runs its prompt once", async () => {
    const id = await propose(await project(), { firstPromptTainted: true });
    const cmd = await peer.command("session.start", id);
    busy(cmd.id);
    await barrier();
    const parked = await state(id);
    expect(parked).toMatchObject({
      status: "provisioning",
      error: null,
      starts: 1,
      refused: 1,
      dispatched: 0,
    });
    const pending = await offer(id);
    expect(pending?.choices).toEqual(["copy", "retry", "cancel"]);
    expect((await decide(id, pending!.attemptId, "copy")).status).toBe(200);
    const copy = await peer.command("session.start", id);
    expect(copy.payload).toMatchObject({ checkout: 1, worktree: true, permissionMode: "default" });
    peer.ack(copy.id);
    const turn = await peer.command("prompt", id);
    const [prompt] = parked!.queue as { id: string }[];
    expect(turn.payload).toMatchObject({ promptId: prompt!.id });
    await barrier();
    expect(await state(id)).toMatchObject({
      starts: 2,
      dispatched: 1,
      queue: [{ id: prompt!.id, status: "dispatched" }],
    });
    expect(await taints(id)).toEqual([true]);
  });

  it("parks a person's Start on a proposal before dispatch while the project has a writer", async () => {
    const active = await writer();
    const id = await propose(active.projectId);
    const parked = await state(id);
    expect(parked).toMatchObject({ status: "provisioning", starts: 1, refused: 1, dispatched: 0 });
    await barrier();
    expect(peer.pending("session.start").filter((f) => f.sessionId === id)).toHaveLength(0);
    const pending = await offer(id);
    expect(pending?.choices).toEqual(["copy", "retry", "cancel"]);
    expect((await decide(id, pending!.attemptId, "retry")).status).toBe(409);
    peer.event(active.id, { type: "session.state", status: "completed" }, 2);
    await barrier();
    expect((await decide(id, pending!.attemptId, "retry")).status).toBe(200);
    const retry = await peer.command("session.start", id);
    expect(retry.payload.worktree).not.toBe(true);
    peer.ack(retry.id);
    await peer.command("prompt", id);
    await barrier();
    expect(await state(id)).toMatchObject({ starts: 2, dispatched: 1, queue: [{ status: "dispatched" }] });
  });

  it("rescues a proposal's session that already failed with the raw code when a person writes to it", async () => {
    const id = await stuck(await project());
    const detail = await owner.request("GET", `${sessions}/${id}`);
    expect((detail.body!.session as { lastError: string }).lastError).toBe(CHECKOUT_BUSY_MESSAGE);
    const [first] = (await state(id))!.queue as { id: string }[];

    const second = await enqueue(id, true);
    const again = await peer.command("session.start", id);
    expect(again.payload).toMatchObject({ checkout: 1 });
    expect(again.payload).not.toHaveProperty("checkoutProjectId");
    busy(again.id);
    await barrier();
    const queue = [{ id: first!.id, status: "queued", file: null }, second];
    expect(await state(id)).toMatchObject({
      status: "provisioning",
      error: null,
      starts: 2,
      refused: 2,
      queue,
    });
    const pending = await offer(id);
    expect(pending?.choices).toEqual(["copy", "retry", "cancel"]);
    expect((await decide(id, pending!.attemptId, "copy")).status).toBe(200);
    const copy = await peer.command("session.start", id);
    peer.ack(copy.id);
    const turn = await peer.command("prompt", id);
    expect(turn.payload).toMatchObject({ promptId: first!.id });
    await barrier();
    expect(await state(id)).toMatchObject({
      starts: 3,
      dispatched: 1,
      queue: [{ ...queue[0], status: "dispatched" }, second],
    });
  });

  it("records the checkout of a session that first starts on a later message", async () => {
    const id = await stuck(await project());
    await enqueue(id);
    const cmd = await peer.command("session.start", id);
    peer.event(
      id,
      {
        type: "session.started",
        runtime: "claude-code",
        runtimeSessionId: "late",
        startCommandId: cmd.id,
        checkout: { kind: "commit", baseSha: "c".repeat(40) },
      },
      1,
    );
    peer.ack(cmd.id);
    await peer.command("prompt", id);
    await barrier();
    expect(await state(id)).toMatchObject({ cursor: "1", conflict: null, starts: 2, dispatched: 1 });
  });

  it("a session that ran before waits for its folder and says so, without a choice, and a message asks again", async () => {
    const { id } = await writer();
    peer.event(id, { type: "session.state", status: "completed" }, 2);
    await barrier();
    const queue = [];
    for (const starts of [2, 3]) {
      queue.push(await enqueue(id));
      const cmd = await peer.command("session.start", id);
      expect(cmd.payload).not.toHaveProperty("checkout");
      peer.ack(cmd.id, false, "checkout_busy");
      await barrier();
      expect(await state(id)).toMatchObject({
        status: "provisioning",
        conflict: null,
        error: null,
        worktree: false,
        starts,
        dispatched: 0,
        queue,
      });
      const shown = (await owner.request("GET", `${sessions}/${id}`)).body!.session as {
        resuming: unknown;
      };
      expect(shown.resuming).toMatchObject({
        state: "retrying",
        detail: expect.stringMatching(/still in use on the computer/),
      });
      expect(await offer(id)).toBeUndefined();
    }
  });

  it.each([
    ["a bot's own session", sql`started_by_agent_id=(select id from app.agents limit 1)`],
    ["an explicit worktree", sql`worktree=true`],
  ])("gives %s no recovery authority when it starts again", async (_name, change) => {
    const id = await stuck(await project());
    await stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      await tx.execute(sql`update app.work_sessions set ${change} where id=${id}`);
      const s = await service().lock(tx, id);
      await service().restart(tx, s!, "reopen");
      const { rows } = await tx.execute(sql`select payload from app.device_commands
        where work_session_id=${id} and kind='session.start' and status<>'failed'`);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).not.toHaveProperty("checkoutProjectId");
    });
  });

  it("keeps a valid choice private across organizations even from a foreign admin", async () => {
    const pending = await refusal();
    const before = await state(pending.id);
    const foreign = await invite(stack, owner, "foreign@example.test", "Foreign", "developer");
    const setup = new pg.Client({ connectionString: stack.db.superuserUrl });
    await setup.connect();
    try {
      const otherOrg = await moveToNewOrganization(setup, foreign.userId, "admin");
      expect(await state(pending.id, otherOrg)).toBeUndefined();
      expect((await foreign.client.request("GET", `${sessions}/${pending.id}`)).status).toBe(404);
      expect((await decide(pending.id, pending.attemptId, "copy", foreign.client)).status).toBe(404);
      expect(await state(pending.id)).toEqual(before);
    } finally {
      await setup.end();
    }
  });

  it("rechecks each author's permission after enqueue and rolls back a stale decision", async () => {
    const { id, attemptId, queued } = await refusal(true, true);
    const member = await invite(stack, owner, "author@example.test", "Author", "developer");
    await grantSessionActions(owner, member.userId, [G.QUEUE]);
    await shareDevice(owner, deviceId, member.userId);
    await setAudience(owner, id, { kind: "people", userIds: [member.userId] });
    const response = await member.client.request("POST", `${sessions}/${id}/prompts`, {
      body: "A second author's intent",
    });
    expect(response.status).toBe(200);
    const before = await state(id);
    const setup = new pg.Client({ connectionString: stack.db.superuserUrl });
    await setup.connect();
    const deny = randomUUID();
    const hub = stack.built.deviceHub;
    const enqueue = hub.enqueue.bind(hub);
    let revoked = false;
    const held = vi.spyOn(hub, "enqueue").mockImplementation(async (tx, cmd) => {
      const result = await enqueue(tx, cmd);
      if (cmd.kind === "session.start" && cmd.workSessionId === id) {
        await setup.query(
          `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect)
          values ($1,$2,'user',$3,'work_session.prompt','deny')`,
          [deny, organizationId, member.userId],
        );
        revoked = true;
      }
      return result;
    });
    try {
      const result = await decide(id, attemptId, "copy");
      expect(revoked).toBe(true);
      expect(result.status).toBe(409);
      await barrier();
      expect(peer.pending("session.start").filter((f) => f.sessionId === id)).toHaveLength(0);
      expect(await state(id)).toEqual(before);
      const audit = await stack.built.core.db.withTenant(
        { organizationId, userId: null },
        async (tx) =>
          (
            await tx.execute(
              sql`select id from app.audit_events where session_id=${id} and action='work_session.checkout_decided'`,
            )
          ).rows,
      );
      expect(audit).toEqual([]);
      expect((await decide(id, attemptId, "cancel")).status).toBe(200);
      expect(await state(id)).toMatchObject({
        status: "completed",
        starts: 1,
        queue: [
          { ...queued, status: "cancelled" },
          { id: response.body!.id, status: "queued" },
        ],
      });
    } finally {
      held.mockRestore();
      await setup.query("delete from app.permission_rules where id=$1", [deny]);
      await setup.end();
    }
  });

  it("rejects a missing upload grant before retry or copy while allowing cancellation", async () => {
    const { id, attemptId, queued } = await refusal(true, true);
    await stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const changed =
        await tx.execute(sql`update app.attachments set work_prompt_id=null,work_prompt_position=null
          where id=${queued.file} and work_prompt_id=${queued.id} returning id`);
      expect(changed.rows).toEqual([{ id: queued.file }]);
    });
    const before = await state(id);
    expect((await decide(id, attemptId, "copy")).status).toBe(409);
    expect((await decide(id, attemptId, "retry")).status).toBe(409);
    expect(await state(id)).toEqual(before);
    expect((await decide(id, attemptId, "cancel")).status).toBe(200);
    expect(await state(id)).toMatchObject({ starts: 1, queue: [{ status: "cancelled", file: null }] });
  });

  it("serializes same-project creation without granting a copy from a row alone", async () => {
    const projectId = await project();
    const ids = await Promise.all([create(projectId), create(projectId)]);
    const statuses = await Promise.all(ids.map((id) => state(id)));
    const parked = statuses.findIndex((row) => row?.conflict);
    expect([0, 1]).toContain(parked);
    expect(statuses[1 - parked]?.conflict).toBeNull();
    const first = await peer.command("session.start", ids[1 - parked]!);
    expect((await offer(ids[parked]!))?.choices).toEqual(["retry", "cancel"]);
    await barrier();
    expect(peer.pending("session.start").filter((f) => f.sessionId === ids[parked])).toHaveLength(0);
    peer.ack(first.id, false, "Start failed");
    await barrier();
  });

  it.each(["identical", "lost", "restored"])(
    "checks a workspace announcement (%s) during start preparation",
    async (change) => {
      const projectId = await project();
      const hub = stack.built.deviceHub;
      const observed = vi.spyOn(hub, "workspaceOn");
      try {
        peer.send({ type: "capabilities", catalogs: [], fullAccessOptIn: false, workspaceMcp: fixtureMcp });
        await barrier();
        const relay = observed.mock.results.at(-1)?.value;
        if (!relay) throw new Error("Missing workspace negotiation");
        const original = relay.grant.bind(relay);
        const held = vi.spyOn(relay, "grant").mockImplementationOnce((cmd) => {
          // The relay captured its offer and is awaiting the real, tenant-scoped session lock.
          const result = original(cmd);
          if (change !== "identical") relay.capabilities(undefined);
          if (change !== "lost") relay.capabilities(structuredClone(fixtureMcp));
          return result;
        });
        try {
          const id = await create(projectId);
          const outcome = await eventually(async () => {
            if ((await state(id))?.status === "failed") return "failed";
            if (peer.pending("session.start").some((f) => f.sessionId === id)) return "sent";
            return undefined;
          });
          expect(held).toHaveBeenCalledOnce();
          if (change === "identical") {
            expect(outcome).toBe("sent");
            const cmd = await peer.command("session.start", id);
            expect(cmd.payload.workspaceMcp).toMatchObject({ version: 1 });
            busy(cmd.id);
            await barrier();
            expect(await state(id)).toMatchObject({ status: "provisioning", starts: 1, refused: 1 });
          } else {
            expect(outcome).toBe("failed");
            expect(await state(id)).toMatchObject({
              // ADR-0200: people read a sentence, never the code.
              error: "This session could not start on the computer. Try again.",
              conflict: null,
              refused: 0,
            });
            expect(peer.pending("session.start").filter((f) => f.sessionId === id)).toHaveLength(0);
          }
        } finally {
          held.mockRestore();
        }
      } finally {
        observed.mockRestore();
        peer.capabilities([]);
        await barrier();
      }
    },
  );

  it("refuses a prior link's offer and requires a freshly negotiated choice after reconnect", async () => {
    const { id, attemptId } = await refusal();
    const before = await state(id);
    await peer.close();
    peer = await connect(false);
    await barrier();
    expect(await offer(id)).toBeUndefined();
    expect((await decide(id, attemptId, "copy")).status).toBe(409);
    await peer.close();
    peer = await connect();
    await barrier();
    const fresh = await offer(id);
    expect(fresh?.attemptId).toMatch(/^[a-f0-9]{64}$/);
    expect(fresh?.attemptId).not.toBe(attemptId);
    expect((await decide(id, attemptId, "retry")).status).toBe(409);
    expect(await state(id)).toEqual(before);
    expect((await decide(id, fresh!.attemptId, "cancel")).status).toBe(200);
  });
});

// ADR-0111: a folder without Git is shared, as in 0.6.8. Only a repository keeps one writer.
describe("shared folders without Git", () => {
  async function park(id: string) {
    await stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx.execute(sql`update app.work_sessions set status='host_offline' where id=${id}`),
    );
    expect(await state(id)).toMatchObject({ status: "host_offline", conflict: null });
  }
  async function member(email: string, projectId: string) {
    const added = await invite(stack, owner, email, "Shared member", "developer");
    await shareDevice(owner, deviceId, added.userId);
    await grantWorkHost(stack, owner, { deviceId, projectId, runtime: "claude-code", maxMode: "default" });
    return added.client;
  }
  async function open(projectId: string, client = owner) {
    const result = await client.request("POST", sessions, {
      projectId,
      runtime: "claude-code",
      title: "Shared session",
      prompt: "Work here too",
    });
    expect(result.status).toBe(200);
    const session = result.body as { id: string; checkoutConflict?: Offer };
    expect(session.checkoutConflict).toBeUndefined();
    const cmd = await peer.command("session.start", session.id);
    expect(cmd.payload).toMatchObject({ checkout: 1 });
    expect(cmd.payload.worktree).not.toBe(true);
    expect(await state(session.id)).toMatchObject({ conflict: null, refused: 0, starts: 1 });
    return { id: session.id, cmd };
  }

  it("starts any number of sessions by several members, including parked ones, without a conflict", async () => {
    const active = await writer(false);
    const other = await member("shared-folder@example.test", active.projectId);
    const parked = await open(active.projectId, other);
    await park(parked.id);
    const mine = await open(active.projectId);
    const again = await open(active.projectId);
    const theirs = await open(active.projectId, other);
    for (const { cmd } of [mine, again, theirs]) peer.ack(cmd.id);
    await barrier();
    expect(await state(active.id)).toMatchObject({ status: "idle", conflict: null, starts: 1 });
    expect(await state(parked.id)).toMatchObject({ status: "host_offline", conflict: null });
  });

  it("retries a device refusal in place while other sessions keep the folder", async () => {
    const active = await writer(false);
    const { id, cmd } = await open(active.projectId);
    busy(cmd.id, false);
    await barrier();
    const pending = await offer(id);
    expect(pending?.choices).toEqual(["retry", "cancel"]);
    expect((await decide(id, pending!.attemptId, "retry")).status).toBe(200);
    const retry = await peer.command("session.start", id);
    expect(retry.payload).toMatchObject({ checkout: 1 });
    expect(retry.payload.worktree).not.toBe(true);
    expect(await state(active.id)).toMatchObject({ status: "idle", starts: 1 });
  });

  it("keeps one writer in a repository, even a parked one", async () => {
    const active = await writer();
    await park(active.id);
    const pending = await known(active.projectId);
    expect(pending.choices).toEqual(["copy", "retry", "cancel"]);
    expect((await decide(pending.id, pending.attemptId, "retry")).status).toBe(409);
  });
});
