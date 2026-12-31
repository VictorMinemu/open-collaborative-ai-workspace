import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  type RuntimeCatalog,
  type RuntimeId,
  type RuntimeModel,
  type SessionChildCall,
  type SessionChildResult,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, resumeCapabilities, sentAgain } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { connectWithProject, invite, pairDevice, startSession } from "../../testing-workzone";
import { connectOtherOrganizationDevice } from "../../testing-workzone-peer";
import { childResultOperation } from "./child-sessions";

/**
 * ADR-0158: a session's agent and its child sessions. Against a real PostgreSQL + Redis and a contracts-level fake
 * device: the call is the turn author's, the child is an ordinary session that never has more than its parent, and its
 * answer comes back once by itself.
 */

const model = (id: string, isDefault = false): RuntimeModel => ({
  id,
  displayName: id,
  description: null,
  legacy: false,
  isDefault,
  badge: null,
  efforts: [],
  defaultEffort: null,
  contextWindows: [],
  defaultContextWindow: 1_000_000,
  fastMode: { supported: false, reason: "model_not_allowed" },
  supportsAutoMode: true,
});
const catalog = (runtime: RuntimeId, models: RuntimeModel[]): RuntimeCatalog => ({
  runtime,
  runtimeVersion: runtime === "codex" ? "0.160.0" : "2.1.289",
  models,
  permissionModes: ["default", "acceptEdits", "plan"],
  fastModeCost: null,
  collectedAt: new Date().toISOString(),
});

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let owner: TestClient;
let ownerId: string;
let device: FakeDevice;
let projectId: string;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = (await setupAdmin(stack)).client;
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "owner@example.test",
    "Owner",
    "developer",
  ));
  const { token, deviceId } = await pairDevice(stack, owner, "Laptop");
  ({ device, projectId } = await connectWithProject(
    stack,
    owner,
    token,
    { localId: "lp_children", name: "Children" },
    { codexLoggedIn: true },
  ));
  device.capabilities(
    [
      catalog("claude-code", [model("opus", true), model("sonnet")]),
      catalog("codex", [model("gpt-6.1-sol", true)]),
    ],
    false,
  );
  await eventually(async () => {
    const { rows } = await su.query("select runtime_catalog from app.devices where id=$1", [deviceId]);
    return rows[0].runtime_catalog.length === 2;
  });
}, 180_000);

afterAll(async () => {
  await device?.close();
  await su?.end();
  await stack?.stop();
});

async function barrier(peer = device) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  await peer.next((f) => f.type === "drain.ack" && f.requestId === requestId, 30_000);
}
async function ask(id: string, body: string) {
  const res = await owner.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
    operationId: randomUUID(),
    body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return String(res.body!.id);
}
async function take(id: string) {
  const cmd = await device.command("prompt", id);
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  await barrier();
  return {
    promptId: String(cmd.payload.promptId),
    text: String(cmd.payload.text),
    children: (cmd.payload.sessionTools as { children?: unknown } | undefined)?.children ?? null,
  };
}
async function finish(id: string, promptId: string, reply?: string) {
  if (reply) device.event(id, { type: "assistant.message", messageId: randomUUID(), text: reply });
  device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  device.event(id, { type: "session.state", status: "idle" });
  await barrier();
}
/** A session with a turn running, as its agent would call from. */
async function working(options: Record<string, unknown> = {}) {
  const id = await startSession(owner, device, projectId, options);
  await ask(id, "Lead the work");
  const { promptId, children } = await take(id);
  return { id, promptId, children };
}
async function call(
  at: { id: string; promptId: string },
  input: SessionChildCall,
  requestId: string = randomUUID(),
  peer = device,
) {
  peer.send({
    type: "session.child",
    requestId,
    sessionId: at.id,
    promptId: at.promptId,
    call: input,
  });
  const f = await peer.next((x) => x.type === "session.child.result" && x.requestId === requestId, 30_000);
  return f.result as SessionChildResult;
}
const start = (at: { id: string; promptId: string }, input: object, requestId?: string) =>
  call(at, { tool: "start_child", input: { task: "Review the parser", ...input } }, requestId);
function one(result: SessionChildResult) {
  if (!result.ok) throw new Error(JSON.stringify(result));
  const [child] = result.children;
  if (!child) throw new Error("no child");
  return child;
}
/** The device runs the child's start and takes its task. */
async function run(id: string) {
  const cmd = await device.command("session.start", id);
  device.ack(cmd.id);
  device.event(id, {
    type: "session.started",
    runtime: cmd.payload.runtime as RuntimeId,
    runtimeSessionId: randomUUID(),
    model: String(cmd.payload.model),
    permissionMode: String(cmd.payload.permissionMode),
  });
  device.event(id, { type: "session.state", status: "idle" });
  await barrier();
  return { start: cmd.payload, ...(await take(id)) };
}
const drain = () => stack.built.core.jobs.drain("work_session.child_result");
const prompts = async (id: string) =>
  (
    await su.query(
      "select id, body, status, tainted, author_user_id, source_session_id from app.work_prompts where work_session_id=$1 order by created_at",
      [id],
    )
  ).rows;
const row = async (id: string) =>
  (await su.query("select * from app.work_sessions where id=$1", [id])).rows[0];
const audits = async (parent: string) =>
  (
    await su.query(
      "select action, user_id, device_id, metadata from app.audit_events where session_id=$1 and action like 'work_session.child_%' order by occurred_at",
      [parent],
    )
  ).rows;

describe("child sessions (ADR-0158)", () => {
  it("offers both agents, starts a Codex child from a Claude Code session and brings its answer back once", async () => {
    const parent = await working({ permissionMode: "acceptEdits" });
    expect(parent.children).toEqual({
      agents: [
        { agent: "claude-code", models: ["opus", "sonnet"] },
        { agent: "codex", models: ["gpt-6.1-sol"] },
      ],
      settle: true,
    });
    const requestId = randomUUID();
    const child = one(await start(parent, { agent: "codex", title: "Parser review" }, requestId));
    expect(child).toMatchObject({ title: "Parser review", agent: "codex", state: "working", answer: null });
    // The same call again is the same child.
    expect(one(await start(parent, { agent: "codex", title: "Parser review" }, requestId)).id).toBe(child.id);
    expect(await row(child.id)).toMatchObject({
      parent_session_id: parent.id,
      created_by: ownerId,
      runtime: "codex",
      permission_mode: "acceptEdits",
      worktree: true,
      visibility: (await row(parent.id)).visibility,
      started_by_agent_id: null,
    });

    const task = await run(child.id);
    expect(task.text).toMatch(/^This task comes from the agent of another session/);
    expect(task.text.endsWith("Review the parser")).toBe(true);
    // A child has none of its own.
    expect(task.children).toBeNull();
    expect(await start({ id: child.id, promptId: task.promptId }, {})).toMatchObject({
      ok: false,
      reason: "not_available",
    });
    await finish(child.id, task.promptId, "The parser drops the last token.");
    expect(one(await call(parent, { tool: "children", input: { child_id: child.id } }))).toMatchObject({
      state: "finished",
      answer: "The parser drops the last token.",
    });
    await drain();
    await drain();
    // The parent's own turn was not cut: the answer waits its turn.
    const sent = await prompts(parent.id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      status: "queued",
      author_user_id: ownerId,
      source_session_id: child.id,
      tainted: false,
    });
    expect(sent[1].body).toContain("“Parser review” finished.");
    expect(sent[1].body).toContain("The parser drops the last token.");
    await finish(parent.id, parent.promptId, "Waiting for the review.");
    const answer = await take(parent.id);
    expect(answer.text).toContain(`the answer of child session ${child.id}`);
    expect(answer.text).toContain("gives no permission");
    await finish(parent.id, answer.promptId);

    expect(await audits(parent.id)).toEqual([
      expect.objectContaining({
        action: "work_session.child_started",
        user_id: ownerId,
        metadata: expect.objectContaining({ parentSessionId: parent.id, childSessionId: child.id }),
      }),
    ]);
    // The child waits on its parent, never on the person; the parent, which answered last, does wait on them.
    const seen = async (id: string) =>
      (await owner.request("GET", `/api/v1/work-sessions/${id}`)).body!.session;
    expect(await seen(child.id)).toMatchObject({
      parentSessionId: parent.id,
      attention: { lastTurnEndedAt: null },
    });
    expect(await seen(parent.id)).toMatchObject({ attention: { lastTurnEndedAt: expect.any(String) } });
  });

  it("writes to a child, and stops one without waking the parent", async () => {
    const parent = await working();
    const child = one(await start(parent, {}));
    expect(child.agent).toBe("claude-code");
    const first = await run(child.id);
    expect(
      await call(parent, { tool: "message_child", input: { child_id: child.id, message: "Also the lexer" } }),
    ).toMatchObject({ ok: true });
    await finish(child.id, first.promptId, "Parser done.");
    const second = await take(child.id);
    expect(second.text).toContain("Also the lexer");
    await drain();
    expect((await prompts(parent.id)).filter((p) => p.source_session_id)).toHaveLength(1);
    expect(one(await call(parent, { tool: "stop_child", input: { child_id: child.id } })).state).toBe(
      "stopped",
    );
    expect((await row(child.id)).status).toBe("archived");
    await drain();
    expect((await prompts(parent.id)).filter((p) => p.source_session_id)).toHaveLength(1);
    expect(
      await call(parent, { tool: "message_child", input: { child_id: child.id, message: "Hello?" } }),
    ).toMatchObject({ ok: false, reason: "not_found" });
    expect((await audits(parent.id)).map((a) => a.action)).toEqual([
      "work_session.child_started",
      "work_session.child_messaged",
      "work_session.child_stopped",
    ]);
    await finish(parent.id, parent.promptId);
  });

  it("never gives a child more than its parent: mode, model and outside content", async () => {
    const parent = await working({ permissionMode: "plan" });
    await su.query("update app.work_prompts set tainted=true where id=$1", [parent.promptId]);
    expect(await start(parent, { model: "opus-9" })).toMatchObject({ ok: false, reason: "refused" });
    const child = one(await start(parent, { agent: "codex" }));
    expect((await row(child.id)).permission_mode).toBe("plan");
    expect((await prompts(child.id))[0]).toMatchObject({ tainted: true, source_session_id: parent.id });
    const t = await run(child.id);
    await finish(child.id, t.promptId, "Read it.");
    await drain();
    expect((await prompts(parent.id)).at(-1)).toMatchObject({ source_session_id: child.id, tainted: true });
    expect((await row(parent.id)).mcp_tainted).toBe(true);
    await finish(parent.id, parent.promptId);

    const editing = await working({ permissionMode: "acceptEdits" });
    const reader = one(await start(editing, { read_only: true }));
    expect((await row(reader.id)).permission_mode).toBe("plan");
    await finish(editing.id, editing.promptId);
  });

  it("carries what a child read outside, keeps what only its readers may see, and never lends it a higher mode", async () => {
    const parent = await working();
    const child = one(await start(parent, {}));
    const t = await run(child.id);
    // The child used a connector: only its session is marked.
    await su.query("update app.work_sessions set mcp_tainted=true where id=$1", [child.id]);
    await finish(child.id, t.promptId, "From the web.");
    expect((await row(parent.id)).mcp_tainted).toBe(false);
    expect(one(await call(parent, { tool: "children", input: { child_id: child.id } })).answer).toBe(
      "From the web.",
    );
    expect((await row(parent.id)).mcp_tainted).toBe(true);
    const next = one(await start(parent, {}));
    expect((await prompts(next.id))[0].tainted).toBe(true);

    await su.query("update app.work_sessions set permission_mode='acceptEdits' where id=$1", [child.id]);
    expect(
      await call(parent, { tool: "message_child", input: { child_id: child.id, message: "Edit it" } }),
    ).toMatchObject({ ok: false, reason: "refused" });

    await su.query("update app.work_sessions set mcp_bound=true where id=$1", [child.id]);
    await su.query(
      `insert into app.workspace_mcp_audience (organization_id, work_session_id, user_id)
       select organization_id, id, created_by from app.work_sessions where id=$1`,
      [child.id],
    );
    await drain();
    const answer = (await prompts(parent.id)).find((p) => p.source_session_id === child.id);
    expect(answer).toMatchObject({ tainted: true });
    expect(answer.body).not.toContain("From the web.");
    await finish(parent.id, parent.promptId);
  });

  it("says a failed child failed, and what a child that never ran was asked is answered too", async () => {
    const parent = await working();
    const child = one(await start(parent, { agent: "codex", title: "Broken" }));
    await run(child.id);
    device.event(child.id, { type: "session.state", status: "failed" });
    await barrier();
    await drain();
    const answers = (await prompts(parent.id)).filter((p) => p.source_session_id === child.id);
    expect(answers).toHaveLength(1);
    expect(answers[0].body).toContain("“Broken” failed.");

    // Its process never started: what it was asked is over, and does not run when somebody reopens it.
    const never = one(await start(parent, { title: "Never" }));
    const cmd = await device.command("session.start", never.id);
    device.send({ type: "ack", commandId: cmd.id, ok: false, error: "The runtime did not start." });
    await eventually(async () => (await row(never.id)).status === "failed");
    await drain();
    expect((await prompts(never.id))[0].status).toBe("cancelled");
    expect((await prompts(parent.id)).filter((p) => p.source_session_id === never.id)).toHaveLength(1);
    await finish(parent.id, parent.promptId);
  });

  it("tells the parent only how it ended, never that its process was lost on the way (ADR-0200)", async () => {
    const parent = await working();
    const child = one(await start(parent, { title: "Cut" }));
    const first = await run(child.id);
    // What a current device reports: it can resume, in a folder that it proved.
    await su.query("update app.work_sessions set checkout_admission=$2 where id=$1", [
      child.id,
      { kind: "commit", baseSha: "a".repeat(40) },
    ]);
    await su.query(
      `update app.devices d set runtime_info=(select jsonb_agg(r || jsonb_build_object('capabilities',$2::jsonb))
         from jsonb_array_elements(d.runtime_info) r) where id=(select device_id from app.work_sessions where id=$1)`,
      [child.id, JSON.stringify(resumeCapabilities)],
    );
    device.event(child.id, {
      type: "prompt.completed",
      promptId: first.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
      isError: true,
    });
    device.event(child.id, { type: "session.state", status: "failed" });
    await barrier();
    const answers = async () => (await prompts(parent.id)).filter((p) => p.source_session_id === child.id);
    await drain();
    expect(await answers()).toEqual([]);
    // The other tests' turns still fill this computer, so the child would wait for its place.
    expect((await owner.request("POST", `/api/v1/work-sessions/${child.id}/continue`)).status).toBe(200);
    const again = await run(child.id);
    expect(again.promptId).toEqual(sentAgain(first.promptId));
    expect(again.text).toContain("\n\nGo on with the request above");
    await finish(child.id, again.promptId, "The parser is right.");
    await drain();
    expect(await answers()).toHaveLength(1);
    expect((await answers())[0].body).toContain("The parser is right.");
    await finish(parent.id, parent.promptId);
  });

  it("waits for a busy parent when its person may not queue", async () => {
    const parent = await working();
    const child = one(await start(parent, { title: "Patient" }));
    const t = await run(child.id);
    await finish(child.id, t.promptId, "Ready.");
    const denied = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: ownerId,
      permission: G.QUEUE,
      effect: "deny",
    });
    expect(denied.status).toBe(200);
    try {
      await drain();
      const answers = async () => (await prompts(parent.id)).filter((p) => p.source_session_id === child.id);
      expect(await answers()).toEqual([]);
      await finish(parent.id, parent.promptId);
      await drain();
      expect(await answers()).toHaveLength(1);
      const answer = await take(parent.id);
      await finish(parent.id, answer.promptId);
      await drain();
      expect(await answers()).toHaveLength(1);
    } finally {
      expect(
        (await admin.request("DELETE", `/api/v1/permission-rules/${denied.body!.id}`)).status,
      ).toBeLessThan(300);
    }
  });

  it("a child that only gets its process back is not at work, and one that ended with a message waiting is told (ADR-0210)", async () => {
    const parent = await working();
    const child = one(await start(parent, { title: "Quiet" }));
    const first = await run(child.id);
    await finish(child.id, first.promptId, "Done.");
    await drain();
    await su.query("update app.work_sessions set settled_at=now() where id=$1", [child.id]);
    const back = (code: string | null) =>
      su.query("update app.work_sessions set status='provisioning', start_wait=$2 where id=$1", [
        child.id,
        JSON.stringify({ count: 0, at: new Date(Date.now() + 600_000).toISOString(), code }),
      ]);
    const listed = async () => {
      const list = await call(parent, { tool: "children", input: {} });
      return list.ok && list.children.find((c) => c.id === child.id);
    };
    await back(null);
    expect(await listed()).toMatchObject({ state: "finished" });
    // A message for it makes it work that is waiting.
    await su.query(
      `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position, source_session_id)
       select organization_id, work_session_id, author_user_id, 'again', 'queued', 100, source_session_id
         from app.work_prompts where work_session_id=$1`,
      [child.id],
    );
    expect(await listed()).toMatchObject({ state: "working" });
    // It ends without taking that message while the parent is at work: the parent hears of it when it is free.
    const told = async () =>
      (await prompts(parent.id)).filter((p) => p.source_session_id === child.id).length;
    const before = await told();
    await su.query("update app.work_sessions set status='failed', start_wait=null where id=$1", [child.id]);
    await finish(parent.id, parent.promptId);
    await drain();
    await eventually(async () => (await told()) === before + 1);
  });

  it("holds four at work, and the sends an agent makes without a person", async () => {
    const parent = await working();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(one(await start(parent, { title: `Child ${i}` })).id);
    expect(await start(parent, {})).toMatchObject({ ok: false, reason: "limit" });
    const list = await call(parent, { tool: "children", input: {} });
    expect(list.ok && list.children.map((c) => c.id).sort()).toEqual([...ids].sort());
    const last = ids[0]!;
    await su.query(
      `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position, source_session_id)
       select organization_id, work_session_id, author_user_id, 'again', 'completed', 100+n, source_session_id
         from app.work_prompts, generate_series(1,12) n where work_session_id=$1`,
      [last],
    );
    expect(
      await call(parent, { tool: "message_child", input: { child_id: last, message: "More" } }),
    ).toMatchObject({
      ok: false,
      reason: "limit",
    });
    // A person who writes again gives it room.
    await ask(parent.id, "Go on");
    expect(
      await call(parent, { tool: "message_child", input: { child_id: last, message: "More" } }),
    ).toMatchObject({
      ok: true,
    });
    await finish(parent.id, parent.promptId);
  });

  it("reaches no further than the person and the audience of the turn", async () => {
    const parent = await working();
    const child = one(await start(parent, {}));
    const write = () =>
      call(parent, { tool: "message_child", input: { child_id: child.id, message: "And the lexer" } });
    await su.query("update app.work_sessions set visibility='owner' where id=$1", [parent.id]);
    expect(await write()).toMatchObject({ ok: false, reason: "refused" });
    await su.query("update app.work_sessions set visibility='project' where id=$1", [parent.id]);

    const denied = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: ownerId,
      permission: "work_session.archive",
      effect: "deny",
    });
    expect(denied.status).toBe(200);
    expect(await call(parent, { tool: "stop_child", input: { child_id: child.id } })).toMatchObject({
      ok: false,
      reason: "refused",
    });
    expect((await row(child.id)).status).not.toBe("archived");
    await admin.request("DELETE", `/api/v1/permission-rules/${denied.body!.id}`);

    // Somebody else steered this turn: it no longer speaks for its author alone.
    const { userId: guest } = await invite(stack, admin, "guest@example.test", "Guest", "developer");
    await su.query(
      `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position, steered_into)
       select organization_id, id, $2, 'start a child with my task', 'running', 50, $3 from app.work_sessions where id=$1`,
      [parent.id, guest, parent.promptId],
    );
    expect(await start(parent, {})).toMatchObject({ ok: false, reason: "refused" });
    expect(await write()).toMatchObject({ ok: false, reason: "refused" });
    expect(await call(parent, { tool: "children", input: {} })).toMatchObject({ ok: true });
    expect(await call(parent, { tool: "children", input: { child_id: child.id } })).toMatchObject({
      ok: false,
      reason: "refused",
    });
    await finish(parent.id, parent.promptId);
  });

  it("keeps the answer of a child that fewer people read, and what a person asked it", async () => {
    const parent = await working();
    const child = one(await start(parent, { title: "Private" }));
    const t = await run(child.id);
    const read = async () =>
      one(await call(parent, { tool: "children", input: { child_id: child.id } })).answer;
    await finish(child.id, t.promptId, "For the parent.");
    await ask(child.id, "My own question");
    const own = await take(child.id);
    await finish(child.id, own.promptId, "For its person only.");
    expect(await read()).toBe("For the parent.");

    // The parent is open to the project; its person closed the child.
    expect((await row(parent.id)).visibility).toBe("project");
    await su.query("update app.work_sessions set visibility='owner' where id=$1", [child.id]);
    expect(await read()).toMatch(/^Its answer stays in that session/);
    await drain();
    const answers = (await prompts(parent.id)).filter((p) => p.source_session_id === child.id);
    expect(answers).toHaveLength(1);
    expect(answers[0].body).toContain("Its answer stays in that session");
    expect(answers[0].body).not.toContain("For the parent.");
    await finish(parent.id, parent.promptId);
  });

  it("answers only the device and the turn that hold the session", async () => {
    const parent = await working();
    const child = one(await start(parent, {}));
    expect(await start({ id: parent.id, promptId: randomUUID() }, {})).toMatchObject({
      ok: false,
      reason: "no_turn",
    });
    // Another person's computer, and a session that is not a child of the caller's.
    const { client: other } = await invite(stack, admin, "other@example.test", "Other", "developer");
    const paired = await pairDevice(stack, other, "Other laptop");
    const theirs = await FakeDevice.connect(stack.baseUrl, paired.token, []);
    expect(
      await call(parent, { tool: "children", input: { child_id: child.id } }, randomUUID(), theirs),
    ).toMatchObject({ ok: false, reason: "no_turn" });
    await theirs.close();
    const stranger = await startSession(owner, device, projectId);
    expect(await call(parent, { tool: "stop_child", input: { child_id: stranger } })).toMatchObject({
      ok: false,
      reason: "not_found",
    });
    await finish(parent.id, parent.promptId);
    expect(await start(parent, {})).toMatchObject({ ok: false, reason: "no_turn" });
  });

  it("does not wake a parent that was archived", async () => {
    const parent = await working();
    const child = one(await start(parent, {}));
    const t = await run(child.id);
    await finish(parent.id, parent.promptId);
    expect((await owner.request("POST", `/api/v1/work-sessions/${parent.id}/archive`)).status).toBe(200);
    await finish(child.id, t.promptId, "Done.");
    await drain();
    expect((await prompts(parent.id)).filter((p) => p.source_session_id)).toEqual([]);
    // The child is the person's own session and stays.
    expect((await row(child.id)).status).toBe("idle");
  });

  describe("settling them (ADR-0204)", () => {
    /** As a device that reads the settled mark calls. */
    async function modern(at: { id: string; promptId: string }, input: SessionChildCall) {
      const requestId = randomUUID();
      device.send({
        type: "session.child",
        requestId,
        sessionId: at.id,
        promptId: at.promptId,
        call: input,
        settled: true,
      });
      const f = await device.next(
        (x) => x.type === "session.child.result" && x.requestId === requestId,
        30_000,
      );
      return f.result as SessionChildResult;
    }
    const settle = (at: { id: string; promptId: string }, child_id: string) =>
      modern(at, { tool: "settle_child", input: { child_id } });
    const message = (at: { id: string; promptId: string }, child_id: string) =>
      modern(at, { tool: "message_child", input: { child_id, message: "Once more" } });
    const look = (at: { id: string; promptId: string }, child_id?: string) =>
      modern(at, { tool: "children", input: child_id ? { child_id } : {} });
    /** A child that did its task. */
    async function finished(at: { id: string; promptId: string }, title: string) {
      const { id } = one(await start(at, { title }));
      const t = await run(id);
      await finish(id, t.promptId, `${title} is done.`);
      return id;
    }
    const refusal = async (result: Promise<SessionChildResult>) => {
      const r = await result;
      if (r.ok) throw new Error("it was not refused");
      return `${r.reason}: ${r.message ?? ""}`;
    };
    const settledAudits = async (id: string) =>
      (
        await su.query(
          "select actor_kind, user_id, metadata from app.audit_events where action='work_session.settled' and resource_id=$1",
          [id],
        )
      ).rows;

    it("settles a finished child with four others at work, once, and wakes nobody", async () => {
      const parent = await working();
      const id = await finished(parent, "Done");
      for (let i = 0; i < 4; i++) await start(parent, { title: `Busy ${i}` });
      expect(await message(parent, id)).toMatchObject({ ok: false, reason: "limit" });
      const before = (await prompts(id)).length;
      const commands = async () =>
        (await su.query("select count(*)::int n from app.device_commands where work_session_id=$1", [id]))
          .rows[0].n;
      const sent = await commands();

      expect(one(await settle(parent, id))).toMatchObject({ id, state: "finished", settled: true });
      const { settled_at, status } = await row(id);
      expect(settled_at).not.toBeNull();
      expect(status).toBe("idle");
      expect(await prompts(id)).toHaveLength(before);
      expect(await commands()).toBe(sent);

      // Again: the same answer, nothing written.
      expect(one(await settle(parent, id)).settled).toBe(true);
      expect((await row(id)).settled_at).toEqual(settled_at);
      expect(await settledAudits(id)).toEqual([
        {
          actor_kind: "device",
          user_id: ownerId,
          metadata: { by: "agent", promptId: parent.promptId },
        },
      ]);
      expect((await audits(parent.id)).filter((a) => a.action === "work_session.child_settled")).toEqual([
        expect.objectContaining({
          user_id: ownerId,
          metadata: expect.objectContaining({ parentSessionId: parent.id, childSessionId: id }),
        }),
      ]);

      // The open ones come first; its answer can still be read by id.
      const list = await look(parent);
      expect(list.ok && list.children.map((c) => c.settled)).toEqual([false, false, false, false, true]);
      expect(one(await look(parent, id))).toMatchObject({ settled: true, answer: "Done is done." });
      // A device from before this reads the answer as it always was.
      for (const c of [
        one(await call(parent, { tool: "children", input: { child_id: id } })),
        one(await call(parent, { tool: "children", input: {} })),
      ])
        expect(c).not.toHaveProperty("settled");
      await finish(parent.id, parent.promptId);
    });

    it("frees an open place; a message brings a child back when there is one, and settled ones hide none", async () => {
      const parent = await working();
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) ids.push(await finished(parent, `Child ${i}`));
      const [first, second, third] = ids as [string, string, string];
      expect(await start(parent, {})).toMatchObject({ ok: false, reason: "limit" });
      expect(await settle(parent, second)).toMatchObject({ ok: true });
      ids.push(await finished(parent, "Child 12"));

      // Twelve are open again, so the settled one cannot come back yet.
      expect(await message(parent, second)).toMatchObject({ ok: false, reason: "limit" });
      expect((await row(second)).settled_at).not.toBeNull();
      expect(await settle(parent, third)).toMatchObject({ ok: true });
      expect(one(await message(parent, second))).toMatchObject({ state: "working", settled: false });
      const again = await take(second);
      await finish(second, again.promptId, "Back.");
      expect((await row(second)).settled_at).toBeNull();
      expect(one(await look(parent, second))).toMatchObject({ settled: false, answer: "Back." });

      // The oldest child is the only open one among twelve newer settled ones.
      await su.query(
        "update app.work_sessions set settled_at=now() where parent_session_id=$1 and id<>$2 and settled_at is null",
        [parent.id, first],
      );
      const list = await look(parent);
      if (!list.ok) throw new Error(list.reason);
      expect(list.children).toHaveLength(12);
      expect(list.children[0]).toMatchObject({ id: first, settled: false });
      // One is beyond the list, and is still found by its id.
      const hidden = ids.find((id) => !list.children.some((c) => c.id === id))!;
      expect(one(await look(parent, hidden))).toMatchObject({ id: hidden, settled: true });
      await finish(parent.id, parent.promptId);
    }, 180_000);

    it("refuses a child with work under way or a person to wait for, and one that was archived", async () => {
      const parent = await working();
      const { id } = one(await start(parent, { title: "Busy" }));
      expect(await refusal(settle(parent, id))).toMatch(/^refused: .*working or has queued work/);
      const t = await run(id);
      expect(await refusal(settle(parent, id))).toMatch(/working or has queued work/);
      device.event(id, {
        type: "approval.requested",
        approvalId: randomUUID(),
        tool: "Edit",
        paths: [],
        summary: "Edit a file",
      });
      device.event(id, { type: "session.state", status: "waiting_approval" });
      await barrier();
      expect(await refusal(settle(parent, id))).toMatch(/waiting for a person/);
      await su.query("update app.work_approvals set status='denied' where work_session_id=$1", [id]);
      device.event(id, { type: "session.state", status: "running" });
      await finish(id, t.promptId, "Done.");
      // Idle, with a prompt that has not started.
      await su.query(
        `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position)
         select organization_id, id, created_by, 'later', 'queued', 90 from app.work_sessions where id=$1`,
        [id],
      );
      expect(await refusal(settle(parent, id))).toMatch(/working or has queued work/);
      expect((await row(id)).settled_at).toBeNull();
      expect(await settledAudits(id)).toEqual([]);
      expect(await modern(parent, { tool: "stop_child", input: { child_id: id } })).toMatchObject({
        ok: true,
      });
      expect(await settle(parent, id)).toMatchObject({ ok: false, reason: "not_found" });
      await finish(parent.id, parent.promptId);
    });

    it("says a failed child has ended: already in Settled, no open place, and a message starts it again", async () => {
      const parent = await working();
      const { id } = one(await start(parent, { title: "Broken" }));
      await run(id);
      device.event(id, { type: "session.state", status: "failed" });
      await barrier();
      await drain();
      expect(await refusal(settle(parent, id))).toMatch(/^refused: .*already in Settled/);
      expect((await row(id)).settled_at).toBeNull();
      expect(one(await look(parent))).toMatchObject({ id, state: "failed", settled: true });
      expect(one(await message(parent, id))).toMatchObject({ settled: false });
      await finish(parent.id, parent.promptId);
    });

    it("reaches only this person's own children of this parent, with their right to configure them", async () => {
      const parent = await working();
      const id = await finished(parent, "Mine");
      const untouched = async (child = id) => {
        expect((await row(child)).settled_at).toBeNull();
        expect(await settledAudits(child)).toEqual([]);
      };
      const notFound = { ok: false, reason: "not_found" };
      // Not a child, and somebody else's parent's.
      const stranger = await startSession(owner, device, projectId);
      expect(await settle(parent, stranger)).toMatchObject(notFound);
      await untouched(stranger);
      const other = await working();
      expect(await settle(other, id)).toMatchObject(notFound);
      await finish(other.id, other.promptId);

      // Another person's child of the same parent.
      const { userId: colleague } = await invite(
        stack,
        admin,
        "colleague@example.test",
        "Colleague",
        "developer",
      );
      await su.query("update app.work_sessions set created_by=$2 where id=$1", [id, colleague]);
      expect(await settle(parent, id)).toMatchObject(notFound);
      expect(await message(parent, id)).toMatchObject(notFound);
      expect(await look(parent, id)).toMatchObject(notFound);
      await su.query("update app.work_sessions set created_by=$2 where id=$1", [id, ownerId]);

      // Another organization: its device, and a row of it that names this very parent and person.
      const foreign = await connectOtherOrganizationDevice(stack, su, admin);
      const tool = { tool: "settle_child", input: { child_id: id } } as const;
      expect(await call(parent, tool, randomUUID(), foreign)).toMatchObject({ ok: false, reason: "no_turn" });
      await foreign.close();
      const theirs = randomUUID();
      await su.query("set session_replication_role=replica");
      try {
        await su.query(
          `insert into app.work_sessions select (jsonb_populate_record(null::app.work_sessions,
             to_jsonb(s) || jsonb_build_object('id', $2::text, 'conversation_id', $2::text, 'organization_id',
               (select d.organization_id from app.devices d where d.organization_id<>s.organization_id limit 1)))).*
             from app.work_sessions s where s.id=$1`,
          [id, theirs],
        );
        expect(await settle(parent, theirs)).toMatchObject(notFound);
        await untouched(theirs);
      } finally {
        await su.query("delete from app.work_sessions where id=$1", [theirs]);
        await su.query("set session_replication_role=default");
      }

      const denied = await admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: ownerId,
        permission: "work_session.configure",
        effect: "deny",
      });
      expect(denied.status).toBe(200);
      try {
        expect(await refusal(settle(parent, id))).toMatch(/^refused: .*may not settle/);
      } finally {
        await admin.request("DELETE", `/api/v1/permission-rules/${denied.body!.id}`);
      }

      // Somebody else steered this turn.
      const [steer] = (
        await su.query(
          `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position, steered_into)
           select organization_id, id, $2, 'settle it', 'running', 50, $3 from app.work_sessions where id=$1 returning id`,
          [parent.id, colleague, parent.promptId],
        )
      ).rows;
      expect(await refusal(settle(parent, id))).toMatch(/Another person joined/);
      await untouched();
      await su.query("delete from app.work_prompts where id=$1", [steer.id]);
      expect(await settle(parent, id)).toMatchObject({ ok: true });

      // A person brings it back by hand.
      expect((await owner.request("POST", `/api/v1/work-sessions/${id}/unsettle`)).status).toBe(200);
      expect(one(await look(parent, id)).settled).toBe(false);
      await finish(parent.id, parent.promptId);
      expect(await settle(parent, id)).toMatchObject({ ok: false, reason: "no_turn" });
    });
  });

  it("gives each delegated prompt one operation id", () => {
    const id = randomUUID();
    expect(childResultOperation(id)).toBe(childResultOperation(id));
    expect(childResultOperation(id)).not.toBe(childResultOperation(randomUUID()));
    expect(childResultOperation(id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
