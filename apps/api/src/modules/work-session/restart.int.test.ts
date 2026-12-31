import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHECKOUT_BUSY,
  CHECKOUT_BUSY_MESSAGE,
  CHECKOUT_GONE,
  CHECKOUT_GONE_MESSAGE,
  WORK_SESSION_GRAINS as G,
  MeResponse,
  PROJECT_FOLDER_UNAVAILABLE,
  SESSION_STILL_RUNNING,
  SESSION_STILL_RUNNING_MESSAGE,
  type WorkPrompt,
  WorkSessionDetail,
} from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { MIGRATIONS_DIR } from "@ocw/db/migrate";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sentAgain } from "../../testing-device";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import {
  connectWithProject,
  createTeamProject,
  errorCode,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  settled,
  shareDevice,
  startSession,
} from "../../testing-workzone";
import { noteStopped, RUNTIME_NOT_READY } from "./restart";
import { WorkSessionService } from "./service";

/**
 * ADR-0200 on a real PostgreSQL + Redis, the full API and a contracts-level fake device: a session whose process was lost
 * comes back by itself, its cut turn goes on once in the same conversation, and a restart never brings back a right.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Connect = NonNullable<Parameters<typeof FakeDevice.connect>[3]>;
type Command = { id: string; payload: Json };
interface Computer {
  device: FakeDevice;
  readonly deviceId: string;
  readonly projectId: string;
  readonly token: string;
  readonly options: Connect;
}

const GO_ON = /^Go on with the request above/;
const root = "/api/v1/work-sessions";
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let owner: TestClient;
let ownerId: string;
let org: string;
const computers: Computer[] = [];

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = (await setupAdmin(stack)).client;
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "dev@restart.example.test",
    "Developer",
    "developer",
  ));
  org = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body).organization.id;
  await grantSessionActions(admin, ownerId, [G.QUEUE]);
}, 180_000);
afterEach(async () => {
  await Promise.all(computers.splice(0).map((c) => c.device.close()));
});
afterAll(async () => {
  await su?.end();
  await stack?.stop();
  vi.unstubAllEnvs();
});

/** The tests of a minute are more pairings and reads than one person makes. */
async function noRateLimit() {
  const redis = stack.built.core.bus.pub;
  for (const key of await redis.keys("ocw:rl:*")) await redis.del(key);
}
let n = 0;
async function computer(options: Connect = {}): Promise<Computer> {
  n += 1;
  await noRateLimit();
  const { token, deviceId } = await pairDevice(stack, owner, `Computer ${n}`);
  const all = { recovery: true, ...options };
  const linked = await connectWithProject(
    stack,
    owner,
    token,
    { localId: `lp_restart_${n}`, name: `Restart ${n}` },
    all,
  );
  const c = { ...linked, token, deviceId, options: all };
  computers.push(c);
  return c;
}
/** Every session has its own copy, so the one-writer rule never decides who comes back. */
const open = (c: Computer, body: Json = {}) =>
  startSession(owner, c.device, c.projectId, { worktree: true, ...body }, { checkout: true });
async function ask(id: string, body: string) {
  const res = await owner.request("POST", `${root}/${id}/prompts`, { operationId: randomUUID(), body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return String(res.body!.id);
}
const detail = async (id: string) => {
  const res = await owner.request("GET", `${root}/${id}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return WorkSessionDetail.parse(res.body);
};
const session = async (id: string) => (await detail(id)).session;
const prompt = async (id: string, promptId: string): Promise<WorkPrompt> => {
  const found = (await detail(id)).prompts.find((p) => p.id === promptId);
  if (!found) throw new Error("no prompt");
  return found;
};
const promptRow = async (id: string) =>
  (await su.query("select * from app.work_prompts where id=$1", [id])).rows[0] as Json;
const sessionRow = async (id: string) =>
  (await su.query("select * from app.work_sessions where id=$1", [id])).rows[0] as Json;

/** Every id a computer was sent a prompt with: a runtime drops one it has already had (`device/delivery-id.ts`). */
const sentIds = new Set<string>();
/** The device takes the session's next prompt and says that it began. */
async function take(c: Computer, id: string) {
  const cmd = (await c.device.command("prompt", id)) as Command;
  expect(sentIds).not.toContain(cmd.payload.promptId);
  sentIds.add(String(cmd.payload.promptId));
  c.device.ack(cmd.id);
  c.device.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  await deviceBarrier(c.device);
  return { promptId: String(cmd.payload.promptId).toLowerCase(), text: String(cmd.payload.text) };
}
async function working(c: Computer, body = "Rename the parser", options: Json = {}) {
  const id = await open(c, options);
  const promptId = await ask(id, body);
  expect(await take(c, id)).toEqual({ promptId, text: body });
  expect((await prompt(id, promptId)).status).toBe("running");
  return { id, promptId };
}
async function finish(c: Computer, id: string, promptId: string, extra: Json = {}) {
  c.device.event(id, {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
    ...extra,
  });
  await deviceBarrier(c.device);
}
/** The computer restarts: the link drops and the new process has none of the sessions (or the ones listed). */
async function restart(c: Computer, alive: string[] = [], options: Connect = {}) {
  await c.device.close();
  c.device = await FakeDevice.connect(stack.baseUrl, c.token, alive, { ...c.options, ...options });
  await deviceBarrier(c.device);
}
const starting = async (c: Computer, id: string) => (await c.device.command("session.start", id)) as Command;
/** The new process runs the session, with the evidence that a later restart asks for. */
async function up(c: Computer, id: string) {
  const cmd = await starting(c, id);
  c.device.ack(cmd.id);
  c.device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    startCommandId: cmd.id,
    checkout: { kind: "commit", baseSha: "a".repeat(40) },
  });
  await deviceBarrier(c.device);
  return cmd.payload;
}
type Runtime = "codex" | "claude-code";
/** The same with the conversation it really has: `started`, `idle` and then the answer, as the daemon sends them. */
function upWith(c: Computer, id: string, commandId: string, threadId: string, runtime: Runtime = "codex") {
  c.device.event(id, { type: "session.started", runtime, runtimeSessionId: threadId });
  c.device.event(id, { type: "session.state", status: "idle" });
  c.device.ack(commandId);
}
/** What the API does every minute, also after its own restart: nothing of it lives in memory. */
async function sweep() {
  const { db, jobs } = stack.built.core;
  await db.withTenant({ organizationId: org, userId: null }, (tx) =>
    jobs.sendInTx(tx, "work_session.pause_scan", {}),
  );
  expect(await jobs.drain("work_session.pause_scan")).toBeGreaterThan(0);
}
/** Nothing more is on its way to the device. */
async function quiet(c: Computer, kind: string) {
  await sweep();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await deviceBarrier(c.device);
  expect(c.device.pending(kind)).toEqual([]);
}
/** The timeline's lines that say the session goes on in a new conversation. */
const renewed = async (id: string) =>
  (
    await su.query(
      `select payload->'event'->>'runtime' as runtime from app.stream_events
        where stream_id=$1 and payload->'event'->>'type'='runtime.thread_renewed' order by seq`,
      [`ws:${id}`],
    )
  ).rows.map((r) => r.runtime as string);
/** What the prompt says of the work before, and what it asks after that. */
function parts(text: string) {
  const [history, asked] = text.split("\n</session_history>\n\n");
  return { history: JSON.parse(history!.split("<session_history>\n")[1]!) as Json, asked: asked! };
}
/** Something is allowed "for this session"; the device is told about one call only. */
async function allowForSession(c: Computer, id: string) {
  const approvalId = randomUUID();
  c.device.emitApproval(id, { approvalId, tool: "Edit", paths: [] });
  await deviceBarrier(c.device);
  const yes = await owner.request("POST", `${root}/${id}/approvals/${approvalId}`, { decision: "session" });
  expect(yes.status, JSON.stringify(yes.body)).toBe(200);
  const answer = (await c.device.command("approval.resolve", id)) as Command;
  expect(answer.payload).toMatchObject({ approvalId, decision: "once" });
  c.device.ack(answer.id);
  c.device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  await deviceBarrier(c.device);
  return approvalId;
}
/** The same tool asks a person again. */
async function asksAgain(c: Computer, id: string) {
  const approvalId = randomUUID();
  c.device.emitApproval(id, { approvalId, tool: "Edit", paths: [] });
  await deviceBarrier(c.device);
  expect((await detail(id)).approvals.find((a) => a.id === approvalId)?.status).toBe("pending");
  expect(c.device.pending("approval.resolve")).toEqual([]);
}
const setPolicy = async (continueAfterRestart: boolean) => {
  const res = await admin.request("PUT", "/api/v1/work-zone-policy", { continueAfterRestart });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

describe("a turn that a restart cut", () => {
  it("goes on once in the same conversation, with the queue behind it and no code on screen", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    const next = await ask(id, "Then the docs");
    await restart(c);

    const start = await starting(c, id);
    expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
    const back = await detail(id);
    expect(back.session).toMatchObject({
      status: "provisioning",
      lastError: null,
      resuming: { state: "continuing", promptId, detail: null },
    });
    expect(back.session.waiting ?? null).toBeNull();
    expect(back.prompts.map((p) => [p.id, p.status])).toEqual([
      [promptId, "queued"],
      [next, "queued"],
    ]);
    c.device.ack(start.id);

    const on = await take(c, id);
    expect(on.promptId).toBe(promptId);
    expect(on.text).toMatch(GO_ON);
    // The conversation has the request, so it is never sent twice.
    expect(on.text).not.toContain("Rename the parser");
    expect((await session(id)).resuming).toMatchObject({ state: "continuing", promptId });
    await finish(c, id, promptId);
    expect(await take(c, id)).toEqual({ promptId: next, text: "Then the docs" });
    expect((await session(id)).resuming).toBeNull();
    await finish(c, id, next);
    await quiet(c, "prompt");
    expect((await detail(id)).prompts.map((p) => p.status)).toEqual(["completed", "completed"]);
  });

  it("goes on once when the computer restarts again before and after the new process is there", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    await starting(c, id);
    await restart(c);
    await up(c, id);
    const sent = (await c.device.command("prompt", id)) as Command;
    expect(sent.payload.promptId).toEqual(sentAgain(promptId));
    sentIds.add(String(sent.payload.promptId));
    // The link is lost with the continuation unanswered. It only asks to look and go on, so it can be sent again.
    await restart(c);
    await up(c, id);
    const on = await take(c, id);
    expect(on).toMatchObject({ promptId, text: expect.stringMatching(GO_ON) });
    await quiet(c, "prompt");
    await finish(c, id, promptId);
    expect((await promptRow(promptId)).status).toBe("completed");
  });

  it("stops at the third cut within an hour; a person's Continue starts the count again", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    await up(c, id);
    await take(c, id);
    await restart(c);
    await up(c, id);
    await take(c, id);
    await restart(c);
    await up(c, id);
    await quiet(c, "prompt");
    expect((await prompt(id, promptId)).status).toBe("failed");
    expect(await session(id)).toMatchObject({
      status: "idle",
      resuming: null,
      lastError: expect.stringMatching(/cut three times within an hour/),
    });

    const again = await working(c, "Another request");
    await restart(c);
    await up(c, again.id);
    await take(c, again.id);
    await restart(c);
    const held = await starting(c, again.id);
    expect((await promptRow(again.promptId)).pause.cuts).toHaveLength(2);
    expect((await owner.request("POST", `${root}/${again.id}/continue`)).status).toBe(200);
    expect((await promptRow(again.promptId)).pause.cuts).toEqual([]);
    c.device.ack(held.id);
    expect((await take(c, again.id)).promptId).toBe(again.promptId);
  });

  it("leaves a quiet session with its time, and so in its place in the list (ADR-0210)", async () => {
    const c = await computer();
    const id = await open(c);
    const settings = { type: "session.settings", model: "m", permissionMode: "default" };
    c.device.event(id, settings);
    await deviceBarrier(c.device);
    const old = "2026-12-01T09:00:00.000Z";
    await su.query("update app.work_sessions set updated_at=$2 where id=$1", [id, old]);
    await c.device.close();
    await eventually(async () => (await session(id)).status === "host_offline");
    await restart(c);
    expect((await session(id)).resuming).toMatchObject({ promptId: null });
    await up(c, id);
    c.device.event(id, settings);
    await deviceBarrier(c.device);
    const back = await session(id);
    expect(back.status).toBe("idle");
    expect(new Date(back.updatedAt).toISOString()).toBe(old);
    // What a person asks for is activity.
    const promptId = await ask(id, "Go");
    await take(c, id);
    await finish(c, id, promptId);
    expect(new Date((await session(id)).updatedAt).getTime()).toBeGreaterThan(new Date(old).getTime());
  });

  it("does nothing on a short network drop: the sessions are alive", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    const asking = await working(c, "Ask first");
    const approvalId = randomUUID();
    c.device.emitApproval(asking.id, { approvalId, tool: "Edit", paths: ["src/a.ts"] });
    await deviceBarrier(c.device);
    const alive = [id, asking.id];
    await restart(c, alive);
    await quiet(c, "prompt");
    // And past the grace period, when the session reads as offline.
    await c.device.close();
    await eventually(async () => (await session(id)).status === "host_offline");
    await restart(c, alive);
    await quiet(c, "prompt");
    expect(c.device.pending("session.start")).toEqual([]);
    expect(await session(id)).toMatchObject({ status: "running", resuming: null });
    expect((await prompt(id, promptId)).status).toBe("running");
    expect((await promptRow(promptId)).pause).toBeNull();
    const kept = await detail(asking.id);
    expect(kept.session.status).toBe("waiting_approval");
    expect(kept.approvals).toMatchObject([{ id: approvalId, status: "pending" }]);
    await finish(c, id, promptId);
    expect((await prompt(id, promptId)).status).toBe("completed");
  });

  it("goes on without the approval of before: that card is over and approves nothing", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    const approvalId = randomUUID();
    c.device.emitApproval(id, { approvalId, tool: "Bash", paths: [] });
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("waiting_approval");
    await restart(c);
    const late = await owner.request("POST", `${root}/${id}/approvals/${approvalId}`, { decision: "once" });
    expect([late.status, errorCode(late)]).toEqual([409, "approval_already_decided"]);
    await up(c, id);
    const on = await take(c, id);
    expect(on.promptId).toBe(promptId);
    expect(on.text).toContain("got no answer and has expired: ask again");
    expect((await detail(id)).approvals).toMatchObject([{ id: approvalId, status: "expired" }]);
    expect(c.device.pending("approval.resolve")).toEqual([]);
    const later = await owner.request("POST", `${root}/${id}/approvals/${approvalId}`, { decision: "once" });
    expect(later.status).toBe(409);
  });

  it("goes on with a message that the device never confirmed: the agent gets it again and looks first", async () => {
    const c = await computer();
    const id = await open(c);
    const unsure = await ask(id, "Publish it");
    const cmd = await c.device.command("prompt", id);
    c.device.ack(cmd.id);
    await deviceBarrier(c.device);
    const next = await ask(id, "Then this");
    await restart(c);
    await up(c, id);
    const on = await take(c, id);
    expect(on.promptId).toBe(unsure);
    expect(on.text).toMatch(/may or may not have reached you/);
    expect(on.text).toContain("The request was:\n\nPublish it");
    expect(await session(id)).toMatchObject({ lastError: null });
    await finish(c, id, unsure);
    expect((await take(c, id)).promptId).toBe(next);
    await finish(c, id, next);
    await quiet(c, "prompt");
    expect((await detail(id)).prompts.map((p) => p.status)).toEqual(["completed", "completed"]);
  });

  it("asks a person about a command that the device never confirmed", async () => {
    const c = await computer();
    const id = await open(c);
    const unsure = await ask(id, "/compact");
    c.device.ack((await c.device.command("prompt", id)).id);
    await deviceBarrier(c.device);
    await restart(c);
    await up(c, id);
    await quiet(c, "prompt");
    expect((await prompt(id, unsure)).status).toBe("failed");
    expect((await session(id)).lastError).toMatch(/before it confirmed the last message/);
  });

  it("asks a person about a message with chosen files, and says the truth when nothing goes on", async () => {
    const c = await computer();
    const unread = async (body: string) => {
      const id = await open(c);
      const promptId = await ask(id, body);
      c.device.ack((await c.device.command("prompt", id)).id);
      await deviceBarrier(c.device);
      return { id, promptId };
    };
    const files = await unread("Review these");
    await su.query("update app.work_prompts set host_file_refs=$2::jsonb where id=$1", [
      files.promptId,
      JSON.stringify({
        checkoutGeneration: randomUUID(),
        files: [{ path: "src/a.ts", identity: "a".repeat(43), expiresAt: "2030-01-01T00:00:00.000Z" }],
      }),
    ]);
    await restart(c);
    await up(c, files.id);
    await quiet(c, "prompt");
    expect((await prompt(files.id, files.promptId)).status).toBe("failed");
    expect((await session(files.id)).lastError).toMatch(/before it confirmed the last message/);
    await setPolicy(false);
    try {
      const off = await unread("Publish it");
      await restart(c, [files.id]);
      await up(c, off.id);
      expect((await session(off.id)).lastError).toMatch(/before it confirmed the last message/);
    } finally {
      await setPolicy(true);
    }
  });

  it("carries the request, and what had joined it, only when the conversation cannot be kept", async () => {
    const c = await computer({ steer: 1 });
    const { id, promptId: earlier } = await working(c, "Use tabs");
    c.device.event(id, { type: "assistant.message", messageId: randomUUID(), text: "I will use tabs." });
    await finish(c, id, earlier);
    const promptId = await ask(id, "Fix the build");
    expect((await take(c, id)).text).toBe("Fix the build");
    const joined = await ask(id, "And the tests");
    await su.query(
      "update app.work_prompts set status='running', steered_into=$2, dispatched_at=now() where id=$1",
      [joined, promptId],
    );
    // The CLI's own conversation cannot be proven on this computer any more.
    await su.query("update app.work_sessions set runtime_session_id=null where id=$1", [id]);
    await restart(c);
    const start = await starting(c, id);
    expect(start.payload).not.toHaveProperty("resumeRuntimeSessionId");
    c.device.ack(start.id);
    c.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: `new-${id}` });
    // The session says it in one line, once.
    expect(await renewed(id)).toEqual(["claude-code"]);
    const { history, asked } = parts((await take(c, id)).text);
    expect(history).toMatchObject({
      firstRequest: { role: "user", text: "Use tabs" },
      messages: [{ text: "I will use tabs." }, { text: "Fix the build" }],
    });
    expect(asked).toMatch(GO_ON);
    expect(asked).toContain("The request was:\n\nFix the build");
    expect(asked).toContain("Added while it ran:\n\nAnd the tests");
    // The history is in the sent copy only.
    const { rows: stored } = await su.query(
      `select payload->>'text' as text from app.device_commands where work_session_id=$1 and kind='prompt'`,
      [id],
    );
    expect(stored.some((r) => r.text.includes("<session_history>"))).toBe(false);
    expect((await promptRow(joined)).status).toBe("completed");
    await finish(c, id, promptId);
    await ask(id, "Thanks");
    expect((await take(c, id)).text).toBe("Thanks");
    await quiet(c, "prompt");
  });
});

describe("a turn that must not go on", () => {
  it("stays ended when a person had stopped it", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    const next = await ask(id, "Later");
    expect((await owner.request("POST", `${root}/${id}/interrupt`)).status).toBe(200);
    await c.device.command("interrupt", id);
    await restart(c);
    await up(c, id);
    expect((await take(c, id)).promptId).toBe(next);
    expect((await prompt(id, promptId)).status).not.toBe("queued");
    expect((await session(id)).lastError).toBeNull();
  });

  it("stays ended for another owner, a waiting change of agent and outside content", async () => {
    const c = await computer();
    const other = await working(c, "Owner");
    const agent = await working(c, "Agent");
    const outside = await working(c, "Outside");
    await su.query(
      `update app.work_prompts set execution_grant=jsonb_set(execution_grant,'{ownerId}',to_jsonb($2::text)) where id=$1`,
      [other.promptId, randomUUID()],
    );
    await su.query(
      `update app.work_sessions set pending_runtime='{"runtime":"codex","model":null}' where id=$1`,
      [agent.id],
    );
    // The mark that a launch from outside content leaves: its prompt runs once (ADR-0181).
    await su.query("update app.work_sessions set tainted_at=now() where id=$1", [outside.id]);
    await su.query(
      `update app.device_commands set payload=payload||jsonb_build_object('launchContext',jsonb_build_object('promptId',$2::text))
        where work_session_id=$1 and kind='session.start'`,
      [outside.id, outside.promptId],
    );
    await restart(c);
    for (const [s, why] of [
      [other, /has another owner now/],
      [agent, /change of agent was waiting/],
      [outside, /came from outside content, so it runs only once/],
    ] as const) {
      expect((await prompt(s.id, s.promptId)).status, String(why)).toBe("failed");
      expect((await session(s.id)).lastError).toMatch(why);
    }
  });

  it("waits for a person's message, as before, when the company turned it off", async () => {
    const plain = await computer();
    const cut = await working(plain, "Rule");
    await setPolicy(false);
    try {
      await restart(plain);
      // The session comes back; its turn waits for a person's message, as before.
      await up(plain, cut.id);
      expect((await prompt(cut.id, cut.promptId)).status).toBe("failed");
      expect((await session(cut.id)).lastError).toMatch(/Send a message to continue/);
      await quiet(plain, "prompt");
    } finally {
      await setPolicy(true);
    }
  });

  it("decides every right again: one that was lost while the computer was off starts nothing", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await c.device.close();
    const denied = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: ownerId,
      permission: "work_session.prompt",
      effect: "deny",
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    try {
      await restart(c);
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (const cmd of c.device.pending("session.start")) c.device.ack(String(cmd.id));
      await quiet(c, "prompt");
      expect((await promptRow(promptId)).status).not.toBe("running");
    } finally {
      const removed = await admin.request("DELETE", `/api/v1/permission-rules/${denied.body!.id}`);
      expect(removed.status).toBeLessThan(300);
    }
    expect((await promptRow(promptId)).status).not.toBe("completed");
    expect((await sessionRow(id)).status).not.toBe("running");
  });

  it("never comes back once it was archived, or on a computer that was removed", async () => {
    const c = await computer();
    const archived = await working(c, "Archived");
    await c.device.close();
    expect((await owner.request("POST", `${root}/${archived.id}/archive`)).status).toBe(200);
    await restart(c);
    await quiet(c, "session.start");
    expect((await sessionRow(archived.id)).status).toBe("archived");

    const gone = await computer();
    const s = await working(gone, "Removed");
    await gone.device.close();
    expect((await owner.request("DELETE", `/api/v1/devices/${gone.deviceId}`)).status).toBe(200);
    await eventually(async () => (await sessionRow(s.id)).status === "failed");
    expect((await promptRow(s.promptId)).status).toBe("failed");
    await sweep();
    expect((await sessionRow(s.id)).status).toBe("failed");
  });
});

describe("a colleague's session on this computer", () => {
  const mayNotWrite = (userId: string) =>
    su.query(
      `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect)
       values($1,$2,'user',$3,'work_session.prompt','deny')`,
      [randomUUID(), org, userId],
    );
  /** The computer's project belongs to a team, and its owner said yes to the colleague's sessions there. */
  async function team(options: Connect = {}) {
    const c = await computer({ permissionModes: ["default", "acceptEdits"], ...options });
    const mate = await invite(stack, admin, `mate-${n}@restart.example.test`, "Mate", "developer");
    const { unitId } = await createTeamProject(stack, admin, {
      name: `Restart team ${n}`,
      members: [{ userId: ownerId }, { userId: mate.userId }],
    });
    await linkRepo(stack, {
      organizationId: org,
      unitId,
      projectId: c.projectId,
      deviceId: c.deviceId,
      linkedBy: ownerId,
    });
    await settled(stack, org);
    await shareDevice(owner, c.deviceId, mate.userId, "acceptEdits");
    const consent = (maxMode: "default" | "acceptEdits") =>
      grantWorkHost(stack, owner, {
        deviceId: c.deviceId,
        projectId: c.projectId,
        runtime: "claude-code",
        maxMode,
      });
    const revoke = async (grant: { id: string; revision: number }) => {
      const grants = `/api/v1/devices/${c.deviceId}/work-host-grants`;
      const { keyGeneration } = (await owner.request("GET", grants)).body!;
      const gone = await owner.request("DELETE", `${grants}/${grant.id}`, {
        keyGeneration,
        expectedRevision: grant.revision,
      });
      expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    };
    /** The colleague's own session, with their turn at work. */
    const theirs = async () => {
      const id = await startSession(
        mate.client,
        c.device,
        c.projectId,
        { worktree: true, permissionMode: "acceptEdits", visibility: { kind: "project" } },
        { checkout: true },
      );
      const sent = await mate.client.request("POST", `${root}/${id}/prompts`, {
        operationId: randomUUID(),
        body: "Rename the parser",
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      return { id, promptId: (await take(c, id)).promptId };
    };
    return { c, mate, consent, revoke, theirs };
  }

  it.each(["the owner's yes", "part of the owner's yes", "the account"])(
    "starts nothing when they lost %s while the computer was off",
    async (lost) => {
      const { c, mate, consent, revoke, theirs } = await team();
      const grant = await consent("acceptEdits");
      const { id, promptId } = await theirs();
      await c.device.close();
      if (lost === "the account")
        expect((await admin.request("POST", `/api/v1/members/${mate.userId}/deactivate`)).status).toBe(200);
      else if (lost === "the owner's yes") await revoke(grant);
      else await consent("default");

      await restart(c);
      await quiet(c, "session.start");
      expect(c.device.pending("prompt")).toEqual([]);
      expect((await promptRow(promptId)).status).not.toBe("completed");
      expect(["running", "idle"]).not.toContain((await sessionRow(id)).status);
    },
  );

  it("goes on after its CLI ended although a waiting message was refused in between", async () => {
    const { c, mate, consent } = await team();
    await consent("acceptEdits");
    const { id, promptId } = await working(c, "Rename the parser", { visibility: { kind: "project" } });
    const waiting = await mate.client.request("POST", `${root}/${id}/prompts`, {
      operationId: randomUUID(),
      body: "And the docs",
    });
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    const theirs = String(waiting.body!.id);
    await mayNotWrite(mate.userId);
    // The failed turn frees the queue, which refuses that message before the device says that the process ended.
    await finish(c, id, promptId, { isError: true });
    expect(await promptRow(theirs)).toMatchObject({ status: "failed", execution_grant: null });
    c.device.event(id, { type: "session.state", status: "failed" });
    await deviceBarrier(c.device);
    await up(c, id);
    expect(await take(c, id)).toMatchObject({ promptId, text: expect.stringMatching(GO_ON) });
  });

  it("asks of whoever presses Continue now what it asks of a message", async () => {
    const { c, mate, consent, revoke, theirs } = await team();
    const grant = await consent("acceptEdits");
    const { id, promptId } = await theirs();
    await restart(c);
    c.device.ack((await starting(c, id)).id, false, "checkout_unavailable");
    await deviceBarrier(c.device);
    await revoke(grant);
    const message = { operationId: randomUUID(), body: "Go on" };
    const refused = [
      await mate.client.request("POST", `${root}/${id}/continue`),
      await mate.client.request("POST", `${root}/${id}/prompts`, message),
    ];
    expect(refused.map((res) => [res.status, errorCode(res)])).toEqual(
      Array(2).fill([409, "host_admission_required"]),
    );
    await quiet(c, "session.start");
    expect((await promptRow(promptId)).pause.free ?? false).toBe(false);
  });

  it.each([true, false])(
    "decides a turn that waits for the person who wrote it when the session gets another owner (still allowed: %s)",
    async (allowed) => {
      const { c, mate, consent, theirs } = await team({ host: "service" });
      await consent("acceptEdits");
      const { id, promptId } = await theirs();
      await restart(c);
      c.device.ack((await starting(c, id)).id, false, "checkout_unavailable");
      await deviceBarrier(c.device);
      const taken = await owner.request("POST", `${root}/${id}/assign`);
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
      expect(await sessionRow(id)).toMatchObject({ created_by: ownerId, status: "provisioning" });
      expect((await promptRow(promptId)).status).toBe("queued");
      if (!allowed) await mayNotWrite(mate.userId);

      const mine = await ask(id, "Then the docs");
      await up(c, id);
      const next = await take(c, id);
      const row = await promptRow(promptId);
      const { rows: payers } = await su.query(
        "select owner_user_id from app.usage_attempts where grant_id=$1",
        [(await promptRow(next.promptId)).execution_grant.id],
      );
      if (allowed) {
        expect(next.promptId).toBe(promptId);
        // The new owner has the session; the turn stays the colleague's, and so does what it uses.
        expect(row.execution_grant).toMatchObject({
          ownerId,
          payerId: mate.userId,
          actorId: mate.userId,
        });
        expect(payers).toEqual([{ owner_user_id: mate.userId }]);
        await finish(c, id, promptId);
        expect((await take(c, id)).promptId).toBe(mine);
      } else {
        // It is refused, never run in the new owner's name, and the owner's own message is not held up.
        expect(next).toEqual({ promptId: mine, text: "Then the docs" });
        expect(row.status).toBe("failed");
        expect(payers).toEqual([{ owner_user_id: ownerId }]);
      }
      const { rows: ran } = await su.query(
        `select user_id from app.audit_events where action='work_prompt.dispatched' and resource_id=$1 order by occurred_at`,
        [promptId],
      );
      expect(ran).toEqual(Array(allowed ? 2 : 1).fill({ user_id: mate.userId }));
    },
  );
});

describe("sessions come back a few at a time", () => {
  /** Runs a computer's whole return, and answers how many turns were at work at once and in which order they went. */
  async function comeBack(c: Computer, sessions: { id: string; promptId: string }[]) {
    const left = new Map(sessions.map((s) => [s.id, s.promptId]));
    const order: string[] = [];
    const atWork: string[] = [];
    let most = 0;
    let mostStarts = 0;
    while (left.size) {
      const starts = c.device.pending("session.start");
      mostStarts = Math.max(mostStarts, starts.length);
      for (const f of starts) await up(c, String(f.sessionId));
      for (const f of c.device.pending("prompt")) {
        const id = String(f.sessionId);
        // What another session's agent asked says so first.
        const { promptId, text } = await take(c, id);
        expect(promptId).toBe(left.get(id));
        expect(text).toMatch(/^(The message below is .*\n\n)?Go on with the request above/s);
        atWork.push(id);
        order.push(id);
      }
      // A turn ends only when nothing else joins it, so the count is the real one.
      await new Promise((resolve) => setTimeout(resolve, 150));
      await deviceBarrier(c.device);
      if (c.device.pending("prompt").length || c.device.pending("session.start").length) continue;
      const { rows } = await su.query(
        "select count(*)::int as n from app.work_sessions where device_id=$1 and status='running'",
        [c.deviceId],
      );
      most = Math.max(most, rows[0].n);
      const done = atWork.shift();
      if (!done) continue;
      await finish(c, done, left.get(done)!);
      left.delete(done);
    }
    return { order, most, mostStarts };
  }

  it("takes back 14 sessions with never more than three at work, people first, and all of them finish", async () => {
    const c = await computer();
    const sessions: { id: string; promptId: string }[] = [];
    for (let i = 0; i < 14; i += 1) sessions.push(await working(c, `Task ${i}`));
    // The two oldest are the work of another session's agent.
    const agents = sessions.slice(0, 2);
    for (const a of agents)
      await su.query("update app.work_prompts set source_session_id=$2 where id=$1", [
        a.promptId,
        sessions[13]!.id,
      ]);
    await restart(c);
    const states = await Promise.all(sessions.map((s) => session(s.id)));
    expect(states.every((s) => s.status === "provisioning" && s.lastError === null)).toBe(true);
    expect(states.filter((s) => s.resuming?.state === "queued").length).toBeGreaterThanOrEqual(11);

    const { order, most, mostStarts } = await comeBack(c, sessions);
    expect(most).toBe(3);
    expect(mostStarts).toBeLessThanOrEqual(3);
    expect(new Set(order).size).toBe(14);
    expect(order).toHaveLength(14);
    expect(order.slice(-2).sort()).toEqual(agents.map((a) => a.id).sort());
    for (const s of sessions) expect((await promptRow(s.promptId)).status).toBe("completed");
    await quiet(c, "prompt");
  }, 240_000);

  it("allows a server six at once", async () => {
    const c = await computer({ host: "service" });
    const sessions: { id: string; promptId: string }[] = [];
    for (let i = 0; i < 8; i += 1) sessions.push(await working(c, `Task ${i}`));
    await restart(c);
    const { most, order } = await comeBack(c, sessions);
    expect(most).toBe(6);
    expect(order).toHaveLength(8);
  }, 180_000);

  it("lets a person's message and Continue now pass the limit", async () => {
    const c = await computer();
    const sessions: { id: string; promptId: string }[] = [];
    for (let i = 0; i < 6; i += 1) sessions.push(await working(c, `Task ${i}`));
    await restart(c);
    await eventually(async () => c.device.pending("session.start").length === 3);
    const waiting: string[] = [];
    for (const s of sessions) if ((await session(s.id)).resuming?.state === "queued") waiting.push(s.id);
    expect(waiting).toHaveLength(3);
    const [first, second, third] = waiting as [string, string, string];
    expect((await owner.request("POST", `${root}/${first}/continue`)).status).toBe(200);
    await starting(c, first);
    const mine = await ask(second, "Hurry, please");
    const start = await starting(c, second);
    c.device.ack(start.id);
    // The cut turn stays ahead of the message that woke it.
    expect((await take(c, second)).text).toMatch(GO_ON);
    expect((await prompt(second, mine)).status).toBe("queued");
    expect((await session(third)).resuming?.state).toBe("queued");

    // Stop on one that waits: it does not come back to work, and its session still starts.
    const stopped = sessions.find((s) => s.id === third)!;
    expect((await owner.request("POST", `${root}/${third}/interrupt`)).status).toBe(200);
    expect((await prompt(third, stopped.promptId)).status).toBe("cancelled");
    expect((await session(third)).resuming).toMatchObject({ state: "queued", promptId: null });
  }, 120_000);

  it("loses nothing when the API restarts too: the minute's scan offers what still waits", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    // The API ends before its background work ran.
    const lost = vi.spyOn(WorkSessionService.prototype, "queueReturns").mockImplementation(() => {});
    await restart(c);
    expect(lost).toHaveBeenCalled();
    expect(await session(id)).toMatchObject({
      status: "provisioning",
      resuming: { state: "queued", promptId },
    });
    expect(c.device.pending("session.start")).toEqual([]);
    lost.mockRestore();
    await sweep();
    await up(c, id);
    expect((await take(c, id)).promptId).toBe(promptId);
    await finish(c, id, promptId);
  });

  it("goes on with the others when one cannot come back, and tries that one again later", async () => {
    const c = await computer();
    const sessions: { id: string; promptId: string }[] = [];
    for (let i = 0; i < 3; i += 1) sessions.push(await working(c, `Task ${i}`));
    const broken = sessions[0]!;
    const start = WorkSessionService.prototype.startHeld;
    const spy = vi.spyOn(WorkSessionService.prototype, "startHeld").mockImplementation(function (
      this: WorkSessionService,
      tx,
      s,
    ) {
      if (s.id === broken.id) throw new Error("cannot start");
      return start.call(this, tx, s);
    });
    try {
      await restart(c);
      for (const s of sessions.slice(1)) {
        await up(c, s.id);
        expect((await take(c, s.id)).promptId).toBe(s.promptId);
      }
      await quiet(c, "session.start");
      const calls = spy.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(spy.mock.calls.length, "it never spins on the one that fails").toBe(calls);
      expect((await promptRow(broken.promptId)).status).toBe("queued");
    } finally {
      spy.mockRestore();
    }
    await sweep();
    await up(c, broken.id);
    expect((await take(c, broken.id)).promptId).toBe(broken.promptId);
  });

  it("lets a message to a session whose start had failed pass the limit too", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_GONE);
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("failed");
    for (let i = 0; i < 3; i += 1) await working(c, `Other ${i}`);
    const mine = await ask(id, "The folder is back");
    await up(c, id);
    expect((await take(c, id)).promptId).toBe(promptId);
    expect((await prompt(id, mine)).status).toBe("queued");
  });
});

/** The wait until the next try is over. */
const due = (id: string) =>
  su.query(
    `update app.work_sessions set start_wait=jsonb_set(start_wait,'{at}',to_jsonb($2::text)) where id=$1`,
    [id, new Date(Date.now() - 1000).toISOString()],
  );
/** A person's message that starts at once. */
async function asked(c: Computer, id: string, body: string) {
  const promptId = await ask(id, body);
  expect(await take(c, id)).toEqual({ promptId, text: body });
  return { promptId };
}

describe("a start that fails for a moment", () => {
  it.each([
    ["checkout_unavailable", /isn’t available on the computer yet/],
    [PROJECT_FOLDER_UNAVAILABLE, /isn’t available on the computer yet/],
    // In a repository the agent of before the crash keeps the folder until its command ends.
    [CHECKOUT_BUSY, /still in use on the computer/],
    [SESSION_STILL_RUNNING, SESSION_STILL_RUNNING_MESSAGE],
  ])(
    "waits on %s with a sentence, keeps the queue and goes on when the folder is back",
    async (code, detail) => {
      const c = await computer();
      const { id, promptId } = await working(c);
      const next = await ask(id, "Afterwards");
      await restart(c);
      const start = await starting(c, id);
      c.device.ack(start.id, false, code);
      // What the runtime also reports after a refused start does not end the wait.
      c.device.event(id, { type: "session.error", message: code });
      c.device.event(id, { type: "session.state", status: "failed" });
      await deviceBarrier(c.device);
      const s = await session(id);
      expect(s).toMatchObject({
        status: "provisioning",
        queuedCount: 2,
        resuming: {
          state: "retrying",
          promptId,
          detail: expect.stringMatching(detail),
        },
      });
      expect(JSON.stringify(s)).not.toContain(code);
      const wait = Date.parse(s.resuming!.until!) - Date.now();
      await quiet(c, "session.start");
      // A folder in use is free within seconds after a crash, so it is asked soon, without the minute's scan.
      if (code === CHECKOUT_BUSY || code === SESSION_STILL_RUNNING) expect(wait).toBeLessThan(3_000);
      else {
        expect(wait).toBeGreaterThan(30_000);
        await su.query(
          `update app.work_sessions set start_wait=jsonb_set(start_wait,'{at}',to_jsonb((now()-interval '1 second')::text)) where id=$1`,
          [id],
        );
        await sweep();
      }
      await up(c, id);
      expect((await take(c, id)).promptId).toBe(promptId);
      await finish(c, id, promptId);
      expect((await take(c, id)).promptId).toBe(next);
      expect((await sessionRow(id)).start_wait).toBeNull();
    },
  );

  it.each([
    [CHECKOUT_BUSY, /still in use on the computer/, 10],
    [SESSION_STILL_RUNNING, SESSION_STILL_RUNNING_MESSAGE, 10],
    [PROJECT_FOLDER_UNAVAILABLE, /isn’t available on the computer yet/, 30],
  ])(
    "a session with nothing to do waits on %s for as long as it takes, and is never failed",
    async (code, detail, longest) => {
      const c = await computer();
      const id = await open(c);
      await finish(c, id, (await asked(c, id, "One")).promptId);
      await restart(c);
      let last = 0;
      for (let i = 1; i <= 10; i += 1) {
        c.device.ack((await starting(c, id)).id, false, code);
        await deviceBarrier(c.device);
        const row = await sessionRow(id);
        expect(row).toMatchObject({ status: "provisioning", start_wait: { count: i, code } });
        last = Math.round((Date.parse(row.start_wait.at) - Date.now()) / 60_000);
        await due(id);
        await sweep();
      }
      expect(last).toBe(longest);
      const start = await starting(c, id);
      expect((await session(id)).resuming).toMatchObject({ state: "continuing", promptId: null });
      c.device.ack(start.id, false, code);
      await deviceBarrier(c.device);
      expect((await session(id)).resuming).toMatchObject({
        state: "retrying",
        promptId: null,
        detail: expect.stringMatching(detail),
      });
      // What a person writes meanwhile asks at once, and is answered when the folder is free.
      const mine = await ask(id, "Are you there?");
      await up(c, id);
      expect(await take(c, id)).toEqual({ promptId: mine, text: "Are you there?" });
    },
    120_000,
  );

  it("asks again at the next connection and as soon as another session of the computer ends", async () => {
    const c = await computer();
    const holder = await open(c);
    const id = await open(c);
    await finish(c, id, (await asked(c, id, "One")).promptId);
    await restart(c, [holder]);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    await quiet(c, "session.start");

    // The runtime of the next connection knows more than the one that said no.
    await restart(c, [holder]);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    expect((await sessionRow(id)).start_wait).toMatchObject({ count: 1, code: CHECKOUT_BUSY });

    c.device.event(holder, { type: "session.state", status: "completed" });
    await deviceBarrier(c.device);
    await up(c, id);
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("idle");
  });

  it("asks again as soon as the computer says that its agent is ready", async () => {
    const c = await computer();
    const id = await open(c);
    await finish(c, id, (await asked(c, id, "One")).promptId);
    await restart(c);
    c.device.ack((await starting(c, id)).id, false, RUNTIME_NOT_READY);
    await deviceBarrier(c.device);
    expect((await session(id)).resuming).toMatchObject({ state: "retrying" });
    await quiet(c, "session.start");
    c.device.send({
      type: "capabilities",
      catalogs: [],
      fullAccessOptIn: false,
      runtimeInfo: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    await up(c, id);
    await eventually(async () => (await session(id)).status === "idle");
  });

  it("asks again when a session that is archived has let its folder go", async () => {
    const c = await computer();
    const holder = await open(c);
    const id = await open(c);
    await finish(c, id, (await asked(c, id, "One")).promptId);
    await restart(c, [holder]);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    expect((await owner.request("POST", `${root}/${holder}/archive`)).status).toBe(200);
    const stop = (await c.device.command("session.stop", holder)) as Command;
    c.device.ack(stop.id);
    await up(c, id);
  });

  it("tries again a start that failed for a reason nobody knows, then says it and stops", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    const why = "Claude Code exited with code 1";
    for (let i = 1; i <= 3; i += 1) {
      c.device.ack((await starting(c, id)).id, false, why);
      await deviceBarrier(c.device);
      expect(await session(id)).toMatchObject({
        status: "provisioning",
        resuming: { state: "retrying", promptId, detail: expect.stringMatching(/could not start/) },
      });
      await due(id);
      await sweep();
    }
    c.device.ack((await starting(c, id)).id, false, why);
    await deviceBarrier(c.device);
    expect(await session(id)).toMatchObject({ status: "failed", lastError: why });
    expect((await promptRow(promptId)).status).toBe("queued");
    // A person who tries again is looking at it.
    expect((await owner.request("POST", `${root}/${id}/continue`)).status).toBe(200);
    c.device.ack((await starting(c, id)).id, false, why);
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("failed");
  });

  it("counts the tries of each reason apart", async () => {
    const c = await computer();
    const { id } = await working(c);
    await restart(c);
    const refuse = async (why: string) => {
      c.device.ack((await starting(c, id)).id, false, why);
      await deviceBarrier(c.device);
      expect((await session(id)).status).toBe("provisioning");
      await due(id);
      await sweep();
    };
    for (let i = 0; i < 5; i += 1) await refuse(CHECKOUT_BUSY);
    await refuse("Claude Code exited with code 1");
    await refuse("checkout_unavailable");
    await up(c, id);
  });

  it("keeps the conversation when the computer goes just as the session is started", async () => {
    const c = await computer();
    const { id } = await working(c);
    await restart(c);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    await su.query("update app.devices set status='offline' where id=$1", [c.deviceId]);
    expect((await owner.request("POST", `${root}/${id}/continue`)).status).toBe(200);
    expect((await sessionRow(id)).runtime_session_id).toBe(`rt-${id}`);
    // The same for one that had failed.
    await su.query("update app.work_sessions set status='failed', start_wait=null where id=$1", [id]);
    expect((await owner.request("POST", `${root}/${id}/continue`)).status).toBe(200);
    expect((await sessionRow(id)).runtime_session_id).toBe(`rt-${id}`);
    await restart(c);
    expect((await up(c, id)).resumeRuntimeSessionId).toBe(`rt-${id}`);
  });

  it("goes on with less when Full access was withdrawn while the computer was away", async () => {
    const c = await computer();
    const { id } = await working(c);
    await su.query("update app.work_sessions set permission_mode='fullAccess' where id=$1", [id]);
    await restart(c);
    const start = await starting(c, id);
    expect(start.payload.permissionMode).not.toBe("fullAccess");
    expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
    expect((await session(id)).permissionMode).not.toBe("fullAccess");
  });

  it("leaves the choice about a busy folder to the person who has just opened the session", async () => {
    const c = await computer();
    const created = await owner.request("POST", root, { projectId: c.projectId, worktree: false });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = String(created.body!.id);
    await starting(c, id);
    await restart(c);
    await starting(c, id);
    expect((await sessionRow(id)).start_wait).toBeNull();
  });

  it("waits too when the process had already said that it was ready", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    const start = await starting(c, id);
    c.device.event(id, { type: "session.state", status: "idle" });
    c.device.ack(start.id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    expect(await session(id)).toMatchObject({
      status: "provisioning",
      resuming: { state: "retrying", promptId },
    });
    await due(id);
    await sweep();
    await up(c, id);
    expect((await take(c, id)).promptId).toBe(promptId);
  });

  it("waits also when the session was still starting for the first time", async () => {
    const c = await computer();
    const created = await owner.request("POST", root, { projectId: c.projectId, worktree: true });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = String(created.body!.id);
    const first = await starting(c, id);
    await restart(c);
    const again = await starting(c, id);
    expect(again.id).toBe(first.id);
    c.device.ack(again.id, false, CHECKOUT_BUSY);
    await deviceBarrier(c.device);
    expect((await session(id)).resuming).toMatchObject({ state: "retrying" });
    await due(id);
    await sweep();
    await up(c, id);
  });

  it("brings back by itself a session that an earlier version had ended for a busy folder", async () => {
    const c = await computer();
    const back = await working(c);
    const other = await working(c, "Another");
    const old = await working(c, "Long ago");
    const end = (id: string, error: string, days = 0) =>
      su.query(
        "update app.work_sessions set status='failed', last_error=$2, updated_at=now()-make_interval(days=>$3) where id=$1",
        [id, error, days],
      );
    await su.query(
      "update app.work_prompts set status='failed', completed_at=now() where id=any($1::uuid[])",
      [[back.promptId, other.promptId, old.promptId]],
    );
    await end(back.id, CHECKOUT_BUSY_MESSAGE);
    await end(other.id, CHECKOUT_GONE_MESSAGE);
    await end(old.id, CHECKOUT_BUSY_MESSAGE, 30);
    // Its message is from three days ago: nobody expects it to run now.
    const stale = await working(c, "Stale");
    await su.query(
      "update app.work_prompts set status='queued', created_at=now()-interval '3 days' where id=$1",
      [stale.promptId],
    );
    await end(stale.id, CHECKOUT_BUSY_MESSAGE);
    const mine = await su.query(
      `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, position, status)
       select organization_id, id, created_by, 'Are you there?', 99, 'queued' from app.work_sessions where id=$1 returning id`,
      [back.id],
    );
    const migrator = new pg.Client({ connectionString: stack.db.migratorUrl });
    await migrator.connect();
    try {
      await migrator.query(
        readFileSync(join(MIGRATIONS_DIR, "20270216090000_busy_sessions_return", "migration.sql"), "utf8"),
      );
    } finally {
      await migrator.end();
    }
    expect(await session(back.id)).toMatchObject({ status: "host_offline", lastError: null });
    expect((await session(other.id)).status).toBe("failed");
    expect((await session(old.id)).status).toBe("failed");
    expect((await session(stale.id)).status).toBe("failed");
    await restart(c);
    expect((await up(c, back.id)).resumeRuntimeSessionId).toBe(`rt-${back.id}`);
    expect(await take(c, back.id)).toEqual({ promptId: mine.rows[0].id, text: "Are you there?" });
    await quiet(c, "session.start");
  });

  it("sends a start again, with its id, when a connected computer never answered it", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    const start = await starting(c, id);
    await quiet(c, "session.start");
    await su.query("update app.device_commands set sent_at=now()-interval '6 minutes' where id=$1", [
      start.id,
    ]);
    await sweep();
    const again = await starting(c, id);
    expect(again.id).toBe(start.id);
    await quiet(c, "session.start");
    c.device.ack(again.id);
    expect((await take(c, id)).promptId).toBe(promptId);
  });

  it("looks again at a queue that waits without a reason", async () => {
    const c = await computer();
    const id = await open(c);
    // What held it is over, and nobody looked again.
    const spy = vi.spyOn(WorkSessionService.prototype, "tryDispatch").mockResolvedValue(null);
    const mine = await ask(id, "Hello?");
    spy.mockRestore();
    expect(c.device.pending("prompt")).toEqual([]);
    expect((await promptRow(mine)).pause).toBeNull();
    await sweep();
    expect(await take(c, id)).toEqual({ promptId: mine, text: "Hello?" });
  });

  it("does not wait for ever: after eight tries it fails with a sentence, and Try again takes the turn up", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await restart(c);
    const waits: number[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const cmd = await starting(c, id);
      c.device.ack(cmd.id, false, "checkout_unavailable");
      await deviceBarrier(c.device);
      const row = await sessionRow(id);
      if (i === 8) break;
      expect(row).toMatchObject({ status: "provisioning", start_wait: { count: i } });
      waits.push(Math.round((Date.parse(row.start_wait.at) - Date.now()) / 60_000));
      expect((await promptRow(promptId)).status).toBe("queued");
      await su.query(
        `update app.work_sessions set start_wait=jsonb_set(start_wait,'{at}',to_jsonb((now()-interval '1 second')::text)) where id=$1`,
        [id],
      );
      await sweep();
    }
    expect(waits).toEqual([1, 2, 5, 10, 20, 30, 30]);
    expect(await session(id)).toMatchObject({
      status: "failed",
      resuming: null,
      lastError: expect.stringMatching(/folder could not be opened on the computer/),
    });
    expect((await promptRow(promptId)).status).toBe("queued");

    expect((await owner.request("POST", `${root}/${id}/continue`)).status).toBe(200);
    await up(c, id);
    expect(await take(c, id)).toMatchObject({ promptId, text: expect.stringMatching(GO_ON) });
    expect((await session(id)).lastError).toBeNull();
  }, 120_000);

  it("fails at once when the folder is gone, and for the first start of a new session", async () => {
    const c = await computer();
    const { id } = await working(c);
    await restart(c);
    c.device.ack((await starting(c, id)).id, false, CHECKOUT_GONE);
    await deviceBarrier(c.device);
    expect(await session(id)).toMatchObject({ status: "failed", lastError: CHECKOUT_GONE_MESSAGE });
    await quiet(c, "session.start");

    const created = await owner.request("POST", root, { projectId: c.projectId, worktree: true });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const fresh = String(created.body!.id);
    c.device.ack((await starting(c, fresh)).id, false, "checkout_unavailable");
    await deviceBarrier(c.device);
    const failed = await session(fresh);
    expect(failed.status).toBe("failed");
    expect(failed.lastError).not.toContain("checkout_unavailable");
  });
});

describe("a CLI that ends by itself", () => {
  it("starts again and its turn goes on, with the next prompt still behind it", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    const next = await ask(id, "Afterwards");
    await finish(c, id, promptId, { isError: true });
    // The queue moved on before the device said that the process had ended: nobody reads this one.
    const unread = (await c.device.command("prompt", id)) as Command;
    expect(unread.payload.promptId).toBe(next);
    c.device.event(id, { type: "session.state", status: "failed" });
    await deviceBarrier(c.device);
    await up(c, id);
    const on = await take(c, id);
    expect(on).toMatchObject({ promptId, text: expect.stringMatching(GO_ON) });
    await finish(c, id, promptId);
    expect((await take(c, id)).promptId).toBe(next);
  });

  it.each(["the CLI ends", "the computer restarts"])(
    "keeps its conversation, and asks again for what had been allowed for the session, when %s",
    async (how) => {
      const c = await computer();
      const { id, promptId } = await working(c);
      await allowForSession(c, id);
      if (how === "the CLI ends") {
        await finish(c, id, promptId, { isError: true });
        c.device.event(id, { type: "session.state", status: "failed" });
        await deviceBarrier(c.device);
      } else await restart(c);

      expect((await up(c, id)).resumeRuntimeSessionId).toBe(`rt-${id}`);
      const on = await take(c, id);
      expect(on.promptId).toBe(promptId);
      expect(on.text).toMatch(GO_ON);
      expect(on.text).not.toContain("Rename the parser");
      expect(await renewed(id)).toEqual([]);
      const { rows } = await su.query(
        "select revoked_at from app.work_session_allowances where work_session_id=$1",
        [id],
      );
      expect(rows).toEqual([{ revoked_at: expect.any(Date) }]);
      await asksAgain(c, id);
    },
  );

  it("starts a new conversation when an answer of an old version may be in it, and carries the history", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    // Before v0.7 the runtime itself was told "for the session", and no turn was recorded with the answer.
    await su.query(
      `insert into app.work_approvals(id,organization_id,work_session_id,request,status,decision,decided_by,decided_at)
       values($1,$2,$3,$4,'approved','session',$5,now())`,
      [randomUUID(), org, id, { tool: "Edit", paths: [], summary: "Old answer" }, ownerId],
    );
    await restart(c);
    expect(await up(c, id)).not.toHaveProperty("resumeRuntimeSessionId");
    expect(await renewed(id)).toEqual(["claude-code"]);
    const on = await take(c, id);
    expect(on.promptId).toBe(promptId);
    const { history, asked } = parts(on.text);
    expect(history.firstRequest.text).toBe("Rename the parser");
    expect(asked).toMatch(GO_ON);
    expect(asked).toContain("The request was:\n\nRename the parser");
    await asksAgain(c, id);
  });

  it("tells the new conversation what a person asked, and never an agent's words as that person's", async () => {
    const c = await computer();
    const { id, promptId } = await working(c, "Written by an agent");
    const { rows } = await su.query(
      `insert into app.agents(organization_id,name,username,instructions,model_provider,model_id,status,scope)
       values($1,'Helper',$2,'Help','mock','mock-1','ready','team') returning id`,
      [org, `helper-${n}`],
    );
    await su.query("update app.work_prompts set author_agent_id=$2 where id=$1", [promptId, rows[0].id]);
    await finish(c, id, promptId);
    const mine = await ask(id, "Written by a person");
    await take(c, id);
    await finish(c, id, mine);
    const next = await ask(id, "And now this");
    await take(c, id);
    // The conversation is gone: nothing proves its folder any more.
    await su.query("update app.work_sessions set runtime_session_id=null where id=$1", [id]);
    await restart(c);
    expect(await up(c, id)).not.toHaveProperty("resumeRuntimeSessionId");
    const on = await take(c, id);
    expect(on.promptId).toBe(next);
    const { history } = parts(on.text);
    expect(history.firstRequest).toMatchObject({ text: "Written by an agent", author: null });
    expect(history.messages).toContainEqual({
      role: "user",
      author: "Developer",
      text: "Written by a person",
    });
  });

  // Claude Code too, since its first turn may be cut before it saved anything.
  it.each(["codex", "claude-code"] as const)(
    "carries the history when %s had not saved its conversation and answers the resume with a new one",
    async (runtime) => {
      const c = await computer({ codexLoggedIn: true });
      const { id, promptId } = await working(c, "Rename the parser", { runtime });
      await restart(c);
      const start = await starting(c, id);
      expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
      // The daemon says which thread it has before it answers the command.
      upWith(c, id, start.id, `new-${id}`, runtime);
      await deviceBarrier(c.device);
      expect(await renewed(id)).toEqual([runtime]);
      const on = await take(c, id);
      expect(on.promptId).toBe(promptId);
      expect(parts(on.text).asked).toContain("The request was:\n\nRename the parser");

      // Cut again: that thread has it all now, so neither the history nor the request is sent twice.
      await restart(c);
      const again = await starting(c, id);
      expect(again.payload.resumeRuntimeSessionId).toBe(`new-${id}`);
      upWith(c, id, again.id, `new-${id}`, runtime);
      await deviceBarrier(c.device);
      const once = await take(c, id);
      expect(once.promptId).toBe(promptId);
      expect(once.text).toMatch(GO_ON);
      expect(once.text).not.toContain("Rename the parser");
      expect(await renewed(id)).toEqual([runtime]);
    },
  );

  // What an older runtime left behind: its CLI ended at every start, since it had no conversation to resume.
  it("brings back with Try again a session that had stopped for that, and its next message carries the request", async () => {
    const c = await computer();
    const { id, promptId } = await working(c, "Rename the parser");
    for (let cut = 1; cut <= 3; cut += 1) {
      await finish(c, id, promptId, { isError: true });
      c.device.event(id, { type: "session.state", status: "failed" });
      await deviceBarrier(c.device);
      if (cut === 3) break;
      await up(c, id);
      expect((await take(c, id)).promptId).toBe(promptId);
    }
    expect((await session(id)).status).toBe("failed");
    expect((await promptRow(promptId)).status).toBe("failed");
    expect((await owner.request("POST", `${root}/${id}/continue`)).status).toBe(200);
    const start = await starting(c, id);
    expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
    upWith(c, id, start.id, `new-${id}`, "claude-code");
    await deviceBarrier(c.device);
    expect(await renewed(id)).toEqual(["claude-code"]);
    const next = await ask(id, "Go on");
    const on = await take(c, id);
    expect(on.promptId).toBe(next);
    const { history, asked } = parts(on.text);
    expect(history.firstRequest.text).toBe("Rename the parser");
    expect(asked).toBe("Go on");
  });

  it("keeps the thread that Codex opens for its first turn, when its tools changed in between", async () => {
    const c = await computer({ codexLoggedIn: true });
    const { id, promptId } = await working(c, "Rename the parser", { runtime: "codex" });
    c.device.event(id, { type: "session.started", runtime: "codex", runtimeSessionId: `first-${id}` });
    await deviceBarrier(c.device);
    expect(await renewed(id)).toEqual([]);
    await restart(c);
    const start = await starting(c, id);
    expect(start.payload.resumeRuntimeSessionId).toBe(`first-${id}`);
    upWith(c, id, start.id, `first-${id}`);
    await deviceBarrier(c.device);
    const on = await take(c, id);
    expect(on.promptId).toBe(promptId);
    expect(on.text).toMatch(GO_ON);
    expect(on.text).not.toContain("Rename the parser");
  });

  it("asks again after a crash between turns too, once a message brings the session back", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await allowForSession(c, id);
    await finish(c, id, promptId);
    c.device.event(id, { type: "session.state", status: "failed" });
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("failed");

    const next = await ask(id, "Now the docs");
    expect((await up(c, id)).resumeRuntimeSessionId).toBe(`rt-${id}`);
    expect(await take(c, id)).toEqual({ promptId: next, text: "Now the docs" });
    await asksAgain(c, id);
  });

  it.each(["the CLI ends", "the computer restarts"])(
    "stays ended, and says why, when the platform had stopped the turn before %s",
    async (how) => {
      const c = await computer();
      const { id, promptId } = await working(c);
      const { db } = stack.built.core;
      await db.withTenant({ organizationId: org, userId: null }, async (tx) => {
        const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, id)).for("update");
        await noteStopped(tx, s!);
      });
      if (how === "the CLI ends") {
        await finish(c, id, promptId, { isError: true });
        c.device.event(id, { type: "session.state", status: "failed" });
        await deviceBarrier(c.device);
        await quiet(c, "session.start");
        expect((await session(id)).status).toBe("failed");
      } else {
        await restart(c);
        await up(c, id);
        await quiet(c, "prompt");
        expect((await session(id)).lastError).toMatch(/what it was allowed to do had changed/);
        // A second restart, before anybody wrote, does not take the sentence away.
        await restart(c);
        await up(c, id);
        expect((await session(id)).lastError).toMatch(/what it was allowed to do had changed/);
      }
      expect((await prompt(id, promptId)).status).toBe("failed");
    },
  );

  it("stays failed when nothing was running", async () => {
    const c = await computer();
    const { id, promptId } = await working(c);
    await finish(c, id, promptId);
    c.device.event(id, { type: "session.state", status: "failed" });
    await deviceBarrier(c.device);
    expect((await session(id)).status).toBe("failed");
    await quiet(c, "session.start");
  });
});

it("keeps one organization's waits out of another's", async () => {
  const c = await computer();
  const { id } = await working(c);
  await restart(c);
  c.device.ack((await starting(c, id)).id, false, "checkout_unavailable");
  await deviceBarrier(c.device);
  const before = await sessionRow(id);
  const { client, userId } = await invite(stack, admin, "other@restart.example.test", "Other", "developer");
  const elsewhere = await moveToNewOrganization(su, userId, "admin");
  expect((await client.request("POST", `${root}/${id}/continue`)).status).toBe(404);
  const touched = await stack.built.core.db.withTenant(
    { organizationId: elsewhere, userId: null },
    async (tx) =>
      (await tx.execute(sql`update app.work_sessions set start_wait=null where id=${id} returning id`)).rows,
  );
  expect(touched).toEqual([]);
  expect(await sessionRow(id)).toEqual(before);
});
