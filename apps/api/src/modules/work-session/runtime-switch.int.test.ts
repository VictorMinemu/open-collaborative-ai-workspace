import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  type RuntimeCatalog,
  type RuntimeId,
  type RuntimeModel,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { connectWithProject, errorCode, invite, pairDevice, startSession } from "../../testing-workzone";

/**
 * ADR-0158: one Work Zone session moves between Claude Code and Codex. Against a real PostgreSQL + Redis and a
 * contracts-level fake device: the change waits for the running turn, the old process leaves through the retirement
 * fence, the new one starts fresh and its first prompt carries the history, and every limit is decided twice.
 */

const model = (id: string, displayName: string, extra: Partial<RuntimeModel> = {}): RuntimeModel => ({
  id,
  displayName,
  description: null,
  legacy: false,
  isDefault: false,
  badge: null,
  efforts: ["low", "medium", "high"].map((value) => ({ value, description: null })),
  defaultEffort: "medium",
  contextWindows: [],
  defaultContextWindow: 1_000_000,
  fastMode: { supported: false, reason: "model_not_allowed" },
  supportsAutoMode: true,
  ...extra,
});
const catalog = (runtime: RuntimeId, models: RuntimeModel[], modes: RuntimeCatalog["permissionModes"]) => ({
  runtime,
  runtimeVersion: runtime === "codex" ? "0.160.0" : "2.1.289",
  models,
  permissionModes: modes,
  fastModeCost: null,
  collectedAt: new Date().toISOString(),
});
const CLAUDE = catalog(
  "claude-code",
  [model("opus", "Claude Opus 5.5", { isDefault: true }), model("sonnet", "Claude Sonnet 5.5")],
  ["default", "acceptEdits", "plan", "auto"],
);
const CODEX = catalog(
  "codex",
  [model("gpt-6.1-sol", "GPT-6.1 Sol", { isDefault: true })],
  ["default", "acceptEdits", "plan"],
);

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let owner: TestClient;
let ownerId: string;
let token: string;
let deviceId: string;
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
  await grantSessionActions(admin, ownerId, [G.QUEUE]);
  const paired = await pairDevice(stack, owner, "Laptop");
  ({ token, deviceId } = paired);
  ({ device, projectId } = await connectWithProject(
    stack,
    owner,
    token,
    { localId: "lp_switch", name: "Switch" },
    { codexLoggedIn: true },
  ));
  device.capabilities([CLAUDE, CODEX], false);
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

/** Everything the peer sent before this is applied. Its own answer only, and patient: this machine is shared. */
async function barrier(peer = device) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  await peer.next((f) => f.type === "drain.ack" && f.requestId === requestId, 30_000);
}
const put = (id: string, body: object, as = owner) =>
  as.request("PUT", `/api/v1/work-sessions/${id}/runtime`, body);
const toCodex = { runtime: "codex", model: "gpt-6.1-sol" };
const toClaude = { runtime: "claude-code", model: "opus" };
const message = (res: { body: Record<string, unknown> | null }) =>
  (res.body?.error as { message?: string } | undefined)?.message;

interface Dto {
  runtime: string;
  model: string | null;
  status: string;
  permissionMode: string;
  lastError: string | null;
  pendingRuntime: { runtime: string; model: string | null } | null;
}
async function session(id: string, as = owner) {
  const res = await as.request("GET", `/api/v1/work-sessions/${id}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.session as Dto;
}
async function ask(id: string, body: string, extra: object = {}) {
  const res = await owner.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
    operationId: randomUUID(),
    body,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return String(res.body!.id);
}
/** The device takes the next prompt and starts it. */
async function take(id: string) {
  const cmd = await device.command("prompt", id);
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  await barrier();
  return { promptId: String(cmd.payload.promptId), text: String(cmd.payload.text) };
}
async function finish(id: string, promptId: string, reply?: string) {
  if (reply) device.event(id, { type: "assistant.message", messageId: randomUUID(), text: reply });
  device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  device.event(id, { type: "session.state", status: "idle" });
  await barrier();
}
async function turn(id: string, body: string, reply: string) {
  await ask(id, body);
  const t = await take(id);
  await finish(id, t.promptId, reply);
  return t;
}
/** The device proves the old process is gone, then runs the replacement. */
async function moved(id: string, runtime: RuntimeId, peer = device) {
  const stop = await peer.command("session.stop", id);
  expect(stop.payload).toEqual({ retireApprovalGeneration: 1 });
  peer.send({
    type: "ack",
    commandId: stop.id,
    ok: true,
    retired: { sessionId: id, deviceGeneration: 1 },
  });
  return started(id, runtime, peer);
}
async function started(id: string, runtime: RuntimeId, peer = device) {
  const start = await peer.command("session.start", id);
  peer.ack(start.id);
  peer.event(id, {
    type: "session.started",
    runtime,
    runtimeSessionId: `${runtime}-${randomUUID()}`,
    model: String(start.payload.model),
    permissionMode: String(start.payload.permissionMode),
  });
  peer.event(id, { type: "session.state", status: "idle" });
  await barrier(peer);
  return start.payload;
}
const commands = async (id: string, kind: string) =>
  (
    await su.query("select count(*)::int n from app.device_commands where work_session_id=$1 and kind=$2", [
      id,
      kind,
    ])
  ).rows[0].n as number;
const switches = async (id: string) =>
  (
    await su.query(
      `select payload->'event' e from app.stream_events where stream_id=$1 and payload->'event'->>'type'='runtime.switched' order by seq`,
      [`ws:${id}`],
    )
  ).rows.map((r) => r.e);

describe("moving a session to another agent (ADR-0158)", () => {
  it("offers the other agent's models in the session's controls", async () => {
    const id = await startSession(owner, device, projectId);
    const res = await owner.request("GET", `/api/v1/work-sessions/${id}/controls`);
    expect(res.status).toBe(200);
    expect(res.body!.switchTo).toEqual([
      expect.objectContaining({
        runtime: "codex",
        available: true,
        message: null,
        models: [expect.objectContaining({ id: "gpt-6.1-sol", available: true })],
      }),
    ]);
  });

  it("goes to Codex and back in one session, with the history on the first prompt only", async () => {
    const id = await startSession(owner, device, projectId);
    await turn(id, "Use tabs in every file", "I will use tabs <everywhere>.");

    const asked = await put(id, toCodex);
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body).toMatchObject({ id, ...toCodex, status: "provisioning", pendingRuntime: null });
    // The old agent's last words are not the new one's.
    device.event(id, { type: "session.state", status: "completed" });
    device.event(id, { type: "assistant.message", messageId: randomUUID(), text: "late words" });
    await barrier();
    expect((await session(id)).status).toBe("provisioning");
    expect(await commands(id, "session.start")).toBe(1);

    const start = await moved(id, "codex");
    expect(start).toMatchObject({ runtime: "codex", model: "gpt-6.1-sol", permissionMode: "default" });
    expect(start).not.toHaveProperty("resumeRuntimeSessionId");
    expect(await session(id)).toMatchObject({ ...toCodex, status: "idle", lastError: null });

    const first = await turn(id, "What did I ask you?", "To use tabs.");
    expect(first.text).toContain("Use tabs in every file");
    expect(first.text).toContain("Owner");
    expect(first.text).toContain("I will use tabs");
    expect(first.text).not.toContain("<everywhere>");
    expect(first.text).not.toContain("late words");
    expect(first.text.endsWith("What did I ask you?")).toBe(true);
    // The history is in the sent copy only.
    const { rows } = await su.query(
      `select p.body, c.payload->>'text' sent from app.work_prompts p
         join app.device_commands c on c.work_session_id=p.work_session_id and c.payload->>'promptId'=p.id::text
        where p.id=$1`,
      [first.promptId],
    );
    expect(rows).toEqual([{ body: "What did I ask you?", sent: "What did I ask you?" }]);
    expect((await turn(id, "And now?", "Nothing.")).text).toBe("And now?");

    expect((await put(id, toClaude)).status).toBe(200);
    expect(await moved(id, "claude-code")).toMatchObject({ runtime: "claude-code", model: "opus" });
    const back = await turn(id, "Summarise", "Tabs.");
    expect(back.text).toContain("Use tabs in every file");
    expect(back.text).toContain("What did I ask you?");
    expect(await switches(id)).toEqual([
      { type: "runtime.switched", from: "claude-code", to: "codex", model: "gpt-6.1-sol" },
      { type: "runtime.switched", from: "codex", to: "claude-code", model: "opus" },
    ]);
    const audit = await su.query(
      "select user_id, metadata from app.audit_events where action='work_session.runtime_switched' and resource_id=$1 order by occurred_at",
      [id],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({
        user_id: ownerId,
        metadata: expect.objectContaining({ from: "claude-code", to: "codex" }),
      }),
      expect.objectContaining({
        user_id: ownerId,
        metadata: expect.objectContaining({ from: "codex", to: "claude-code" }),
      }),
    ]);
  });

  it("waits for the running turn, then moves before the next prompt in the queue", async () => {
    const id = await startSession(owner, device, projectId);
    await ask(id, "Long work");
    const running = await take(id);
    const res = await put(id, toCodex);
    expect(res.body).toMatchObject({ runtime: "claude-code", status: "running", pendingRuntime: toCodex });
    const queued = await ask(id, "Go on", { requestedMode: "queue" });
    await barrier();
    expect(await commands(id, "session.stop")).toBe(0);
    expect(await commands(id, "interrupt")).toBe(0);

    await finish(id, running.promptId, "Done with the long work.");
    expect(await commands(id, "prompt")).toBe(1);
    await moved(id, "codex");
    const next = await take(id);
    expect(next.promptId).toBe(queued);
    expect(next.text).toContain("Done with the long work.");
    expect(await session(id)).toMatchObject({ ...toCodex, status: "running", pendingRuntime: null });
    await finish(id, next.promptId);
  });

  it("choosing the current agent cancels the waiting change", async () => {
    const id = await startSession(owner, device, projectId);
    await ask(id, "Work");
    const running = await take(id);
    expect((await put(id, toCodex)).body).toMatchObject({ pendingRuntime: toCodex });
    const res = await put(id, { runtime: "claude-code", model: "sonnet" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ runtime: "claude-code", model: "sonnet", pendingRuntime: null });
    await finish(id, running.promptId);
    expect(await commands(id, "session.stop")).toBe(0);
    expect(await session(id)).toMatchObject({ runtime: "claude-code", status: "idle" });
  });

  it("does not carry an approval given for the session, nor a mode the new agent lacks", async () => {
    const id = await startSession(owner, device, projectId, { permissionMode: "acceptEdits" });
    await ask(id, "Edit");
    const t = await take(id);
    const approvalId = randomUUID();
    device.event(id, {
      type: "approval.requested",
      approvalId,
      tool: "Bash",
      summary: "Synthetic operation",
      paths: [],
    });
    await barrier();
    expect(
      (
        await owner.request("POST", `/api/v1/work-sessions/${id}/approvals/${approvalId}`, {
          decision: "session",
        })
      ).status,
    ).toBe(200);
    device.ack((await device.command("approval.resolve", id)).id);
    device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
    await finish(id, t.promptId);
    const live = () =>
      su.query("select 1 from app.work_session_allowances where work_session_id=$1 and revoked_at is null", [
        id,
      ]);
    expect((await live()).rowCount).toBe(1);
    await su.query("update app.work_sessions set permission_mode='auto' where id=$1", [id]);
    expect((await put(id, toCodex)).status).toBe(200);
    expect((await live()).rowCount).toBe(0);
    expect(await moved(id, "codex")).toMatchObject({ permissionMode: "acceptEdits" });
    expect(await session(id)).toMatchObject({ permissionMode: "acceptEdits" });
  });

  it("decides again when the turn ends: a model the organization blocked meanwhile stays out", async () => {
    const id = await startSession(owner, device, projectId);
    await ask(id, "Work");
    const running = await take(id);
    expect((await put(id, toCodex)).status).toBe(200);
    const {
      artifactPolicyRevision: expectedArtifactPolicyRevision,
      updatedAt: _at,
      knownModels: _models,
      serverFileMaxBytes: _bytes,
      ...policy
    } = (await admin.request("GET", "/api/v1/work-zone-policy")).body!;
    const allowedModels = { ...(policy.allowedModels as object), codex: ["another-model"] };
    const changed = await admin.request("PUT", "/api/v1/work-zone-policy", {
      ...policy,
      expectedArtifactPolicyRevision,
      allowedModels,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    try {
      expect(errorCode(await put(id, toCodex))).toBeDefined();
      await finish(id, running.promptId);
      const s = await session(id);
      expect(s).toMatchObject({ runtime: "claude-code", status: "idle", pendingRuntime: null });
      expect(s.lastError).toMatch(/Codex/);
      expect(await commands(id, "session.stop")).toBe(0);
      const blocked = await owner.request("GET", `/api/v1/work-sessions/${id}/controls`);
      expect(blocked.body!.switchTo).toEqual([
        expect.objectContaining({
          models: [expect.objectContaining({ available: false, reason: "org_policy" })],
        }),
      ]);
    } finally {
      const { artifactPolicyRevision } = (await admin.request("GET", "/api/v1/work-zone-policy")).body!;
      const restored = await admin.request("PUT", "/api/v1/work-zone-policy", {
        ...policy,
        expectedArtifactPolicyRevision: artifactPolicyRevision,
      });
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    }
  });

  it("rescues a failed session: the next prompt starts on the chosen agent", async () => {
    const id = await startSession(owner, device, projectId);
    await turn(id, "Remember blue", "Blue.");
    device.event(id, { type: "session.state", status: "failed" });
    await barrier();
    const res = await put(id, toCodex);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: "failed", pendingRuntime: toCodex });
    await ask(id, "Which colour?");
    expect(await commands(id, "session.stop")).toBe(0);
    expect(await started(id, "codex")).toMatchObject(toCodex);
    const t = await take(id);
    expect(t.text).toContain("Remember blue");
    await finish(id, t.promptId);
  });

  it("finishes the move after the device comes back without the old process", async () => {
    // The sessions of the tests before would come back too, and ahead of this one (ADR-0210).
    await su.query("update app.work_sessions set status='completed' where device_id=$1", [deviceId]);
    const id = await startSession(owner, device, projectId);
    await turn(id, "Hello", "Hi.");
    expect((await put(id, toCodex)).status).toBe(200);
    await device.command("session.stop", id);
    const seq = device.seq;
    await device.close();
    device = await FakeDevice.connect(stack.baseUrl, token, [], { codexLoggedIn: true });
    device.seq = seq;
    expect(await started(id, "codex")).toMatchObject(toCodex);
    expect(await session(id)).toMatchObject({ ...toCodex, status: "idle" });
    // The new agent's own thread survives the next reconnect as usual.
    expect((await turn(id, "Still there?", "Yes.")).text).toContain("Hello");
  });

  it("moves at once a session that waits because its own agent is not ready (ADR-0210)", async () => {
    const { rows } = await su.query(
      "select id from app.work_sessions where device_id=$1 and status<>'archived'",
      [deviceId],
    );
    for (const row of rows)
      await su.query("update app.work_sessions set status='completed' where id=$1", [row.id]);
    const id = await startSession(owner, device, projectId);
    await su.query(
      "update app.work_sessions set status='provisioning', runtime_session_id='rt-old', start_wait=$2 where id=$1",
      [id, { count: 3, at: new Date(Date.now() + 1_800_000).toISOString(), code: "runtime_not_ready" }],
    );
    const { rows: was } = await su.query("select runtime_info from app.devices where id=$1", [deviceId]);
    await su.query(
      `update app.devices set runtime_info=(select jsonb_agg(case when r->>'id'='claude-code'
          then r||'{"installed":false}'::jsonb else r end) from jsonb_array_elements(runtime_info) r) where id=$1`,
      [deviceId],
    );
    try {
      const res = await put(id, toCodex);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const start = await device.command("session.start", id);
      expect(start.payload).toMatchObject({ runtime: "codex" });
      expect(await session(id)).toMatchObject({ runtime: "codex", pendingRuntime: null });
      device.ack(start.id);
      await barrier();
    } finally {
      await su.query("update app.devices set runtime_info=$2::jsonb where id=$1", [
        deviceId,
        JSON.stringify(was[0].runtime_info),
      ]);
    }
  });

  it("refuses an agent that cannot run, with the reason, and changes nothing", async () => {
    const id = await startSession(owner, device, projectId);
    const unknown = await put(id, { runtime: "codex", model: "nope" });
    expect(unknown.status).toBe(403);
    await su.query(
      `update app.devices set runtime_info=(select jsonb_agg(case when r->>'id'='codex' then r||'{"loggedIn":false}' else r end)
         from jsonb_array_elements(runtime_info) r) where id=$1`,
      [deviceId],
    );
    try {
      const signedOut = await put(id, toCodex);
      expect(signedOut.status).toBe(409);
      expect(message(signedOut)).toMatch(/Codex is not signed in/);
      const controls = await owner.request("GET", `/api/v1/work-sessions/${id}/controls`);
      expect(controls.body!.switchTo).toEqual([
        expect.objectContaining({ available: false, message: expect.stringMatching(/not signed in/) }),
      ]);
    } finally {
      await su.query(
        `update app.devices set runtime_info=(select jsonb_agg(case when r->>'id'='codex' then r||'{"loggedIn":true}' else r end)
           from jsonb_array_elements(runtime_info) r) where id=$1`,
        [deviceId],
      );
    }
    expect(await session(id)).toMatchObject({ runtime: "claude-code", pendingRuntime: null, status: "idle" });
    expect((await owner.request("POST", `/api/v1/work-sessions/${id}/archive`)).status).toBe(200);
    expect((await put(id, toCodex)).status).toBe(409);
  });

  it("is refused to people without the right, and to another organization", async () => {
    const id = await startSession(owner, device, projectId);
    const { client: outsider } = await invite(stack, admin, "out@example.test", "Out", "developer");
    expect((await put(id, toCodex, outsider)).status).toBe(404);
    const { client: foreign, userId } = await invite(stack, admin, "far@example.test", "Far", "admin");
    await moveToNewOrganization(su, userId, "admin");
    expect((await put(id, toCodex, foreign)).status).toBe(404);
    expect(await session(id)).toMatchObject({ runtime: "claude-code", pendingRuntime: null });
  });
});

describe("on a colleague's computer (ADR-0085)", () => {
  it("needs the owner's standing consent for the new agent", async () => {
    const core = await workSessionCore(
      stack,
      admin,
      su,
      (await invite(stack, admin, "host@example.test", "Host", "developer")).client,
    );
    const requester = core.requester.client;
    core.device.capabilities([CLAUDE, CODEX], false);
    await eventually(async () => {
      const { rows } = await su.query("select runtime_catalog from app.devices where id=$1", [core.deviceId]);
      return rows[0].runtime_catalog.length === 2;
    });
    await su.query(
      `update app.devices set shared=true, share_max_mode='acceptEdits', runtime_info=(select jsonb_agg(r||'{"loggedIn":true}') from jsonb_array_elements(runtime_info) r) where id=$1`,
      [core.deviceId],
    );
    const { rows } = await su.query("select key_generation g, owner_user_id o from app.devices where id=$1", [
      core.deviceId,
    ]);
    const consent = (runtime: RuntimeId, maxMode: string) =>
      core.host.client.request("POST", `/api/v1/devices/${core.deviceId}/work-host-grants`, {
        scope: { kind: "project", projectId: core.projectId },
        runtime,
        maxMode,
        keyGeneration: rows[0].g,
        expectedRevision: 0,
      });
    expect((await consent("claude-code", "acceptEdits")).status).toBe(200);
    const id = await startSession(requester, core.device, core.projectId, {
      operationId: randomUUID(),
      permissionMode: "acceptEdits",
    });
    const refused = await put(id, toCodex, requester);
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe("host_admission_required");
    expect(await session(id, requester)).toMatchObject({ runtime: "claude-code" });

    expect((await consent("codex", "default")).status).toBe(200);
    const res = await put(id, toCodex, requester);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const generation = Number(rows[0].g);
    const stop = await core.device.command("session.stop", id);
    core.device.send({
      type: "ack",
      commandId: stop.id,
      ok: true,
      retired: { sessionId: id, deviceGeneration: generation },
    });
    // Never above what the owner allows this agent.
    expect(await started(id, "codex", core.device)).toMatchObject({
      runtime: "codex",
      permissionMode: "default",
    });
    await core.device.close();
  });
});
