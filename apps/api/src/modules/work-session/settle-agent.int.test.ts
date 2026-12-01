import { createHash, randomUUID } from "node:crypto";
import {
  SESSION_RENAME_DECIDE_WITHIN_MS,
  type SessionSettleFrame,
  SessionSettleResultFrame,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import { CLAUDE_CATALOG, CODEX_CATALOG, invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.13.1.1.2-02 Task 3 (D-06, D-08, ADR-0049): the session's agent settles its session through `ocw_session` ›
 * `settle`, which the device sends as `session.settle` on the Device Link. The API alone decides it, in the device's
 * tenant, under the session lock: the device that runs the session, a turn of that session in flight, an author who
 * still reads the session and may configure it, within the decide window. The answer `session.settle.result` goes on
 * the requesting socket only. Settling a settled session is a success with no write. Real PostgreSQL + Redis.
 *
 * Organization A: Víctor (admin), Pia (developer) owns "Pia's Mac" (the session's device), Ana (developer) owns
 * "Ana's Mac" (another device of the same organization). Organization B: one device inserted directly.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let pia: TestClient;
let piaId: string;
let pias: FakeDevice;
let piasId: string;
let anas: FakeDevice;
let intruder: FakeDevice;
let projectId: string;

/** Create a session and bring it to idle. */
async function started(): Promise<string> {
  const res = await pia.request("POST", "/api/v1/work-sessions", { projectId, title: "Agent settle" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const id = res.body!.id as string;
  const start = await pias.command("session.start", id);
  pias.ack(start.id);
  pias.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    permissionMode: "default",
  });
  pias.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => (await sessionRow(id)).status === "idle");
  return id;
}

/** Pia sends a prompt; the device receives it (`dispatched`) and, with `running`, reports it started. */
async function inFlight(sessionId: string, running = false): Promise<string> {
  const res = await pia.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body: "go on" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const promptId = res.body!.id as string;
  const cmd = await pias.command("prompt", sessionId);
  expect(cmd.payload.promptId).toBe(promptId);
  pias.ack(cmd.id);
  if (running) pias.event(sessionId, { type: "prompt.started", promptId });
  await eventually(async () => (await promptStatus(promptId)) === (running ? "running" : "dispatched"));
  return promptId;
}

function complete(sessionId: string, promptId: string) {
  pias.event(sessionId, { type: "prompt.started", promptId });
  pias.event(sessionId, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  return eventually(async () => (await promptStatus(promptId)) === "completed");
}

async function settle(
  dev: FakeDevice,
  sessionId: string,
  promptId: string,
): Promise<SessionSettleResultFrame["result"]> {
  const requestId = randomUUID();
  dev.send({ type: "session.settle", requestId, sessionId, promptId });
  const frame = await dev.next((f) => f.type === "session.settle.result" && f.requestId === requestId);
  return SessionSettleResultFrame.parse(frame).result;
}

const refused = async (dev: FakeDevice, sessionId: string, promptId: string) => {
  const result = await settle(dev, sessionId, promptId);
  if (result.ok) throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  return result.reason;
};

const sessionRow = async (id: string) =>
  (
    await su.query(
      "select status, settled_at::text as settled_at, updated_at::text as updated_at from app.work_sessions where id = $1",
      [id],
    )
  ).rows[0] as { status: string; settled_at: string | null; updated_at: string };

const promptStatus = async (id: string) =>
  ((await su.query("select status from app.work_prompts where id = $1", [id])).rows[0] as Json)
    .status as string;

const settledAudits = async (id: string) =>
  (
    await su.query(
      "select actor_kind, actor_id, user_id, agent_id, device_id, metadata from app.audit_events where action = 'work_session.settled' and resource_id = $1 order by occurred_at, id",
      [id],
    )
  ).rows as Json[];

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  orgId = (setup.body!.organization as Json).id as string;
  ({ client: pia, userId: piaId } = await invite(stack, admin, "pia@example.test", "Pia Paz", "developer"));
  const ana = (await invite(stack, admin, "ana@example.test", "Ana Alvarez", "developer")).client;

  const paired = await pairDevice(stack, pia, "Pia's Mac");
  piasId = paired.deviceId;
  pias = await FakeDevice.connect(stack.baseUrl, paired.token);
  pias.send({
    type: "projects.sync",
    projects: [{ localId: "lp_web", name: "web", gitRemote: null, defaultBranch: "main" }],
  });
  await pias.next((f) => f.type === "projects.ack");
  pias.capabilities([CLAUDE_CATALOG, CODEX_CATALOG]);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [piasId]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 2;
  });
  projectId = (await su.query("select id from app.projects where device_id = $1", [piasId])).rows[0]
    .id as string;

  anas = await FakeDevice.connect(stack.baseUrl, (await pairDevice(stack, ana, "Ana's Mac")).token);

  // Organization B: a device of its own, inserted directly (the rename-agent test's pattern).
  const orgB = randomUUID();
  const userB = randomUUID();
  const tokenB = `ocwd_${randomUUID()}`;
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `o-${orgB}`,
  ]);
  await su.query("insert into auth.user (id, name, email) values ($1, 'B', $2)", [userB, `${userB}@b.test`]);
  await su.query(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash, shared, status, runtime_info) values ($1, $2, $3, 'B mac', 'darwin', $4, true, 'online', '[]')",
    [randomUUID(), orgB, userB, createHash("sha256").update(tokenB).digest("hex")],
  );
  intruder = await FakeDevice.connect(stack.baseUrl, tokenB);
}, 240_000);

afterAll(async () => {
  try {
    for (const d of [pias, anas, intruder]) await d?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

describe("the session's agent settles it (D-06)", () => {
  it("settles during its turn, audits the device and the turn, goes live; a second call is a no-op success", async () => {
    const id = await started();
    const promptId = await inFlight(id);
    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
    const row = await sessionRow(id);
    expect(row.settled_at).not.toBeNull();
    // Settling never stops the turn.
    expect(await promptStatus(promptId)).toBe("dispatched");

    const rows = await settledAudits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: "device",
      actor_id: piasId,
      device_id: piasId,
      user_id: piaId,
      agent_id: null,
      metadata: { by: "agent", promptId },
    });

    const updated = await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.updated' order by seq desc limit 1",
      [`ws:${id}`],
    );
    expect(updated.rows[0].payload.settledAt).toEqual(expect.any(String));

    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
    expect(await settledAudits(id)).toHaveLength(1);
    expect(await sessionRow(id)).toEqual(row);
  });

  it("names the bot that wrote the turn in the audit", async () => {
    const id = await started();
    const promptId = await inFlight(id, true);
    const botId = (
      await su.query(
        "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id) values ($1, 'Scout', 'scout', 'Help', 'mock', 'mock-1') returning id",
        [orgId],
      )
    ).rows[0].id as string;
    await su.query("update app.work_prompts set author_agent_id = $2 where id = $1", [promptId, botId]);
    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
    expect((await settledAudits(id))[0]).toMatchObject({ user_id: piaId, agent_id: botId });
  });
});

describe("a re-dispatched turn keeps its own settle (D-03, review WR-01)", () => {
  it("the agent settles in its turn, the daemon lost the runtime, the arbiter re-sends that prompt: still settled; a new prompt reopens", async () => {
    const id = await started();
    const res = await pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "go on" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const promptId = res.body!.id as string;
    const cmd = await pias.command("prompt", id);
    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
    const { settled_at: settledAt } = await sessionRow(id);
    expect(settledAt).not.toBeNull();

    // The daemon restarted and lost the runtime: the prompt goes back to the head of the queue, the session restarts
    // and the arbiter sends the SAME prompt again once it is idle. That is the same work, not new work.
    pias.ack(cmd.id, false, "Session not active");
    const restart = await pias.command("session.start", id);
    pias.ack(restart.id);
    pias.event(id, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `rt-${id}`,
      permissionMode: "default",
    });
    pias.event(id, { type: "session.state", status: "idle" });
    const again = await pias.command("prompt", id);
    expect(again.payload.promptId).toBe(promptId);
    pias.ack(again.id);
    await eventually(async () => (await promptStatus(promptId)) === "dispatched");
    expect((await sessionRow(id)).settled_at).toBe(settledAt);
    await complete(id, promptId);
    await sleep(100);
    expect((await sessionRow(id)).settled_at).toBe(settledAt);

    // Genuinely new work still brings it back (D-03).
    const next = await inFlight(id);
    expect((await sessionRow(id)).settled_at).toBeNull();
    await complete(id, next);
  });
});

describe("refused settles change nothing (D-06, T-07.13.1.1.2-02-02)", () => {
  it("another device of the organization and a device of another organization: not_available; replies stay on their socket", async () => {
    const id = await started();
    const promptId = await inFlight(id);
    const before = await sessionRow(id);
    expect(await refused(anas, id, promptId)).toBe("not_available");
    expect(await refused(intruder, id, promptId)).toBe("not_available");
    expect(await refused(pias, randomUUID(), promptId)).toBe("not_available");
    expect(await sessionRow(id)).toEqual(before);
    expect(await settledAudits(id)).toEqual([]);
    // The answers went only to the sockets that asked: no other device got Pia's.
    const anasBefore = anas.frames.filter((f) => f.type === "session.settle.result").length;
    const intruderBefore = intruder.frames.filter((f) => f.type === "session.settle.result").length;
    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
    await sleep(200);
    expect(anas.frames.filter((f) => f.type === "session.settle.result")).toHaveLength(anasBefore);
    expect(intruder.frames.filter((f) => f.type === "session.settle.result")).toHaveLength(intruderBefore);
  });

  it("no turn in flight: a finished prompt, another session's prompt, a bad id and an archived session", async () => {
    const id = await started();
    const promptId = await inFlight(id);
    await complete(id, promptId);
    expect(await refused(pias, id, promptId)).toBe("no_turn");

    const other = await started();
    const otherPrompt = await inFlight(other);
    expect(await refused(pias, id, otherPrompt)).toBe("no_turn");
    expect(await refused(pias, id, "not-a-prompt-id")).toBe("no_turn");

    const archived = await started();
    const archivedPrompt = await inFlight(archived);
    const res = await pia.request("POST", `/api/v1/work-sessions/${archived}/archive`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await eventually(async () => (await sessionRow(archived)).status === "archived");
    expect(await refused(pias, archived, archivedPrompt)).toBe("no_turn");
    for (const s of [id, other, archived]) {
      expect(await settledAudits(s)).toEqual([]);
      expect((await sessionRow(s)).settled_at).toBeNull();
    }
  });

  it("a settle the API decides after the window passed changes nothing (not_available)", async () => {
    const id = await started();
    const promptId = await inFlight(id, true);
    const before = await sessionRow(id);
    const handler = stack.built.deviceHub.sessionToolHandler;
    if (!handler?.onSessionSettle) throw new Error("no settle handler");
    const replies: SessionSettleResultFrame[] = [];
    const frame: SessionSettleFrame = {
      type: "session.settle",
      requestId: randomUUID(),
      sessionId: id,
      promptId,
    };
    await handler.onSessionSettle(
      { deviceId: piasId, organizationId: orgId, ownerUserId: piaId },
      frame,
      (reply) => {
        replies.push(reply);
        return "sent";
      },
      Date.now() - SESSION_RENAME_DECIDE_WITHIN_MS - 1,
    );
    expect(replies).toEqual([
      {
        type: "session.settle.result",
        requestId: frame.requestId,
        result: { ok: false, reason: "not_available" },
      },
    ]);
    expect(await sessionRow(id)).toEqual(before);
    expect(await settledAudits(id)).toEqual([]);
    // In time, the same turn settles the session.
    expect(await settle(pias, id, promptId)).toEqual({ ok: true });
  });

  it("an author who no longer reads the session, then one who lost configure: not_available", async () => {
    const id = await started();
    const promptId = await inFlight(id, true);
    const before = await sessionRow(id);
    // Ana reads nothing of Pia's owner-only session: she stands in for an author an audience change removed.
    const anaId = (await su.query("select id from auth.user where email = 'ana@example.test'")).rows[0]
      .id as string;
    await su.query("update app.work_prompts set author_user_id = $2 where id = $1", [promptId, anaId]);
    expect(await refused(pias, id, promptId)).toBe("not_available");
    await su.query("update app.work_prompts set author_user_id = $2 where id = $1", [promptId, piaId]);

    // A deny rule takes `work_session.configure` from Pia after the turn was dispatched (last: it stays).
    const denied = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: piaId,
      permission: "work_session.configure",
      effect: "deny",
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(await refused(pias, id, promptId)).toBe("not_available");
    expect(await sessionRow(id)).toEqual(before);
    expect(await settledAudits(id)).toEqual([]);
  });
});
