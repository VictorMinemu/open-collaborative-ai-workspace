import { randomUUID } from "node:crypto";
import { AgentChannelEventTypes, AgentWorkSessionEvent, CHAT_CONSENT_HEADER } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { useTestWeb } from "../../testing-web";
import { deviceBarrier } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  invite,
  pairDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0160: the assistant follows the Work Zone sessions its person asked it to start or prompt. How each of its prompts
 * ended, what the session asks and what failed come back to the same chat as a turn of the assistant, and the person
 * answers there. Real PostgreSQL + Redis + pg-boss and a fake device; jobs run through `core.jobs.drain`.
 */
vi.setConfig({ testTimeout: 40_000 });

const CELL_TOKEN = "ocw-test-cell-token-work-session-follow-0123456789";
const HELLO = { steer: 1, controlTargets: 1, personalSetup: 1 } as const;
const QUEUE = "work_session.bot_sync";
// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let samId: string;
let orgId: string;
let botId: string;
let dmId: string;
let device: FakeDevice;
let deviceId: string;
let deviceToken: string;
let projectId: string;
const web = useTestWeb();

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>) {
  const r = await res;
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
const rows = async (q: string, args: unknown[] = []) => (await su.query(q, args)).rows as Json[];

async function raw(path: string, body: Json, consent?: string) {
  const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${CELL_TOKEN}`,
      "content-type": "application/json",
      ...(consent ? { [CHAT_CONSENT_HEADER]: consent } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Json;
  if (res.status >= 300) throw new Error(`cell ${res.status}: ${JSON.stringify(json)}`);
  return { ...json, consent: res.headers.get(CHAT_CONSENT_HEADER) } as Json;
}
/** One call of the assistant in a turn, with the permission claim its plugin would add. */
const cell = (t: Json, path: string, body: Json, claim: string | null = "current;once") =>
  raw(path, { eventId: t.eventId, agentId: botId, ...body }, claim ? `${t.eventId};${claim}` : undefined);

/** Sam writes to their assistant and its turn is delivered. */
async function says(text: string) {
  await finishFixtureTurns(stack, su, dmId);
  await su.query("delete from app.agent_usage_daily");
  const msg = await ok(sam.request("POST", `/api/v1/conversations/${dmId}/messages`, { body: text }));
  const eventId = await eventually(
    async () =>
      (await rows("select event_id from app.agent_turns where message_id = $1", [msg.id]))[0]?.event_id as
        | string
        | undefined,
  );
  return { eventId, messageId: msg.id as string };
}
/** The assistant writes in the chat, as the reply of a turn. */
const replies = (eventId: string, text: string) =>
  raw("/messages", {
    agentId: botId,
    conversationId: dmId,
    threadRootMessageId: null,
    eventId,
    text,
    idempotencyKey: randomUUID(),
  });

const promptsOf = (id: string) =>
  rows("select * from app.work_prompts where work_session_id = $1 order by position, created_at", [id]);
const statusOf = async (id: string) =>
  (await rows("select status from app.work_sessions where id = $1", [id]))[0]?.status as string;
const followOf = async (id: string) =>
  (await rows("select * from app.bot_work_sessions where work_session_id = $1", [id]))[0];
const cardOf = async (messageId: string) =>
  (await rows("select * from app.message_cards where message_id = $1", [messageId]))[0] as Json;

/** «lanza la sesión»: the assistant starts it with the person's words, and the device takes the first prompt. */
async function launched(prompt = "Fix the invoice total") {
  const t = await says("lanza una sesión para arreglar el total de facturas");
  const out = await cell(t, "/work-zone/proposals", { projectId, deviceId, prompt, another: true });
  expect(out.consent).toMatch(/^applied;\/work-zone\//u);
  const id = out.consent.split("/").at(-1) as string;
  device.ack((await device.command("session.start", id)).id);
  device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(id, { type: "session.state", status: "idle" });
  await runs(id);
  return { id, turn: t };
}
/** The device takes the next prompt and reports it running. */
async function runs(id: string) {
  const command = await device.command("prompt", id);
  device.ack(command.id);
  const promptId = command.payload.promptId as string;
  device.event(id, { type: "prompt.started", promptId });
  await eventually(
    async () =>
      (await rows("select status from app.work_prompts where id = $1", [promptId]))[0]?.status === "running",
  );
  return promptId;
}
async function ends(id: string, over: Json = {}, text = "The total is right now.") {
  const [p] = await rows(
    "select id from app.work_prompts where work_session_id = $1 and status = 'running'",
    [id],
  );
  device.event(id, { type: "assistant.message", messageId: randomUUID(), text });
  device.event(id, {
    type: "prompt.completed",
    promptId: p?.id,
    usage: { inputTokens: 1, outputTokens: 1 },
    ...over,
  });
  await deviceBarrier(device);
}

/** Runs the wake jobs now, and answers this session's new wakes. */
const seen = new Map<string, number>();
async function wakes(id: string) {
  await su.query(
    "update pgboss.job set start_after = now() where name = $1 and state in ('created', 'retry')",
    [QUEUE],
  );
  await stack.built.core.jobs.drain(QUEUE);
  const all = await rows(
    `select payload || jsonb_build_object('seq', seq) as payload from app.stream_events
      where stream_id = $1 and type = $2 and payload->'workSession'->>'workSessionId' = $3 order by seq`,
    [`cell:${orgId}`, AgentChannelEventTypes.workSession, id],
  );
  const fresh = all.slice(seen.get(id) ?? 0);
  seen.set(id, all.length);
  return fresh.map((r) => AgentWorkSessionEvent.parse(r.payload) as Json);
}

/** The session asks for permission in the middle of its turn. */
async function asks(id: string, summary: string, paths: string[] = []) {
  const approvalId = randomUUID();
  device.emitApproval(id, { approvalId, tool: paths.length ? "Edit" : "Bash", paths, summary });
  await eventually(async () => (await statusOf(id)) === "waiting_approval");
  return approvalId;
}
const decisionOf = async (approvalId: string) =>
  (
    await rows("select status, decision, decided_by from app.work_approvals where id = $1", [approvalId])
  )[0] as Json;

beforeAll(async () => {
  process.env.OCW_DEVICE_OFFLINE_GRACE_MS = "300";
  stack = await startTestStack({
    env: { ...web.env(), OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  ({ client: sam, userId: samId } = await invite(stack, victor, "sam@example.test", "Sam Lee", "developer"));
  const personal = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  botId = personal.agent.id;
  dmId = personal.dmId;
  const paired = await pairDevice(stack, sam, "MacBook Pro");
  deviceId = paired.deviceId;
  deviceToken = paired.token;
  ({ device, projectId } = await connectWithProject(
    stack,
    sam,
    paired.token,
    { localId: "lp_billing", name: "billing-api" },
    HELLO,
  ));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  await deviceBarrier(device);
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  await su.query("update app.work_sessions set status = 'archived' where status <> 'archived'");
  await su.query("delete from pgboss.job where name = $1", [QUEUE]);
  await su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  await su.query(
    "update app.agent_turns set tainted = false, member_data = false, session_output_read = false",
  );
});

describe("a session the assistant started comes back to the chat", () => {
  it("shows its state while the chat stays free, and tells how it ended", async () => {
    const { id, turn } = await launched();
    const follow = (await followOf(id)) as Json;
    expect(follow).toMatchObject({
      agent_id: botId,
      requester_user_id: samId,
      sponsor_user_id: samId,
      profile_id: null,
      origin_conversation_id: dmId,
      origin_message_id: turn.messageId,
      origin_event_id: turn.eventId,
    });
    // The session is the person's, not the agent's: nothing it could do to a session of its own.
    expect((await rows("select started_by_agent_id from app.work_sessions where id = $1", [id]))[0]).toEqual({
      started_by_agent_id: null,
    });
    expect(await wakes(id)).toEqual([]);
    const live = await cardOf(follow.card_message_id);
    expect(live).toMatchObject({ kind: "work_zone", status: "running", platform_owned: true });
    expect(JSON.stringify(live.actions)).toContain(`/work-zone/${id}`);

    // Meanwhile they keep talking: their next message is a turn of its own.
    const meanwhile = await says("mientras, ¿qué hora es en Tokio?");
    expect(meanwhile.eventId).not.toBe(turn.eventId);

    await ends(id);
    const [wake, ...more] = await wakes(id);
    expect(more).toEqual([]);
    expect(wake).toMatchObject({
      conversation: { id: dmId },
      workSession: { workSessionId: id, transition: "turn_done", pendingApprovals: 0 },
    });
    expect(wake?.workSession.summary).not.toContain("The total is right now");
    // It may read this session in that turn, to tell the result, and nothing else of the Work Zone.
    const at = { eventId: wake?.eventId };
    const [ledger] = await rows("select tools, origin_kind from app.agent_turns where event_id = $1", [
      wake?.eventId,
    ]);
    expect(ledger?.origin_kind).toBe("work_session");
    expect(ledger?.tools).toContain("ocw_work_zone_read");
    expect(ledger?.tools).not.toContain("ocw_work_zone_control");
    const read = await cell(at, "/work-zone/sessions", { action: "get", workSessionId: id }, null);
    expect(JSON.stringify(read.read.output)).toContain("The total is right now.");
    const other = await startSession(sam, device, projectId, { title: "Something else" });
    expect(
      await cell(at, "/work-zone/sessions", { action: "get", workSessionId: other }, null),
    ).toMatchObject({ ok: false, code: "not_in_turn" });
    expect((await cardOf(follow.card_message_id)).status).not.toBe("running");
    expect(await wakes(id)).toEqual([]);
  });

  it("tells a turn that failed, a session that failed and a computer that went away", async () => {
    const first = await launched();
    await ends(first.id, { isError: true });
    expect((await wakes(first.id)).map((w) => w.workSession.transition)).toEqual(["failed"]);

    const second = await launched();
    device.event(second.id, { type: "session.state", status: "failed" });
    await eventually(async () => (await statusOf(second.id)) === "failed");
    expect((await wakes(second.id)).map((w) => w.workSession.transition)).toEqual(["failed"]);
    expect(await wakes(second.id)).toEqual([]);

    const third = await launched();
    await device.close();
    await eventually(async () => (await statusOf(third.id)) === "host_offline");
    expect((await wakes(third.id)).map((w) => w.workSession.transition)).toEqual(["offline"]);
    device = await FakeDevice.connect(stack.baseUrl, deviceToken, undefined, HELLO);
    device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
    await deviceBarrier(device);
  });

  it("says on the card that the folder is in use while the session waits for the person's choice", async () => {
    await device.close();
    device = await FakeDevice.openPaired(stack.baseUrl, deviceToken);
    device.send({
      type: "hello",
      protocolVersion: 1,
      sessions: [],
      checkout: 1,
      device: { name: "MacBook Pro", platform: "linux" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    });
    try {
      await device.next((f) => f.type === "welcome");
      const t = await says("lanza una sesión para revisar los impuestos");
      const out = await cell(t, "/work-zone/proposals", { projectId, deviceId, prompt: "Check the taxes" });
      const id = out.consent.split("/").at(-1) as string;
      const command = await device.command("session.start", id);
      const checkoutConflict = { reason: "checkout_busy", committed: true };
      device.send({ type: "ack", commandId: command.id, ok: false, checkoutConflict });
      await deviceBarrier(device);
      // Nothing failed and nothing ended, so the assistant is not woken. The card says whose turn it is.
      expect(await wakes(id)).toEqual([]);
      const card = await cardOf(((await followOf(id)) as Json).card_message_id);
      expect(card).toMatchObject({ status: "pending", status_label: "Folder in use" });
      expect(card.fields).toContainEqual({ label: "Step", value: "Open it to choose" });
    } finally {
      await device.close();
      device = await FakeDevice.connect(stack.baseUrl, deviceToken, undefined, HELLO);
      device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
      await deviceBarrier(device);
    }
  });

  it("is quiet about the person's own work, and about a turn they stopped", async () => {
    const { id } = await launched();
    await ends(id);
    expect(await wakes(id)).toHaveLength(1);
    await ok(sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "my own next step" }));
    await runs(id);
    await asks(id, "rm -r build");
    expect(await wakes(id)).toEqual([]);
    await ends(id);
    expect(await wakes(id)).toEqual([]);

    const stopped = await launched();
    await ends(stopped.id, { interrupted: true });
    expect(await wakes(stopped.id)).toEqual([]);
  });

  it("follows a session of the person's own once they ask the assistant to continue it", async () => {
    const id = await startSession(sam, device, projectId, { title: "Billing work" });
    expect(await followOf(id)).toBeUndefined();
    const t = await says("dile que añada un test");
    const sent = await cell(t, "/work-zone/control", {
      action: "prompt",
      workSessionId: id,
      text: "Add a test",
    });
    expect(sent.consent).toMatch(/^applied;/u);
    expect(await followOf(id)).toMatchObject({ origin_message_id: t.messageId });
    await runs(id);
    await ends(id);
    expect((await wakes(id)).map((w) => w.workSession.transition)).toEqual(["turn_done"]);
  });

  it("comes back to the chat they last asked from", async () => {
    const { id } = await launched();
    await ends(id);
    await wakes(id);
    const before = (await followOf(id)) as Json;
    const chat = await ok(sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: "Otra cosa" }));
    const chatId = (chat.id ?? chat.chat?.id ?? chat.conversationId) as string;
    const main = dmId;
    dmId = chatId;
    try {
      const t = await says("sigue con la sesión de facturas");
      const sent = await cell(t, "/work-zone/control", {
        action: "prompt",
        workSessionId: id,
        text: "Go on",
      });
      expect(sent.consent).toMatch(/^applied;/u);
      const after = (await followOf(id)) as Json;
      expect(after.origin_conversation_id).toBe(chatId);
      expect(after.card_message_id).not.toBe(before.card_message_id);
      expect(JSON.stringify((await cardOf(before.card_message_id)).notices)).toContain("another chat");
      await runs(id);
      await ends(id);
      expect((await wakes(id)).map((w) => w.conversation.id)).toEqual([chatId]);
    } finally {
      dmId = main;
    }
  });

  it("on somebody else's computer, once its owner lets it start", async () => {
    const paired = await pairDevice(stack, victor, "Server One");
    const host = await connectWithProject(stack, victor, paired.token, {
      localId: "lp_server_one",
      name: "yt-research",
    });
    try {
      await su.query("update app.devices set host_kind = 'service' where id = $1", [paired.deviceId]);
      await ok(victor.request("PATCH", `/api/v1/devices/${paired.deviceId}`, { shared: true }));
      const t = await says("lánzala en el servidor de Víctor");
      const out = await cell(t, "/work-zone/proposals", {
        projectId: host.projectId,
        deviceId: paired.deviceId,
        prompt: "Find the videos",
      });
      expect(out.state).toBe("waiting_for_owner");
      const [ask] = (await ok(victor.request("GET", "/api/v1/work-admissions"))).requests as Json[];
      await ok(
        victor.request("POST", `/api/v1/work-admissions/${ask?.requestId}/decision`, {
          expectedRevision: 1,
          decision: "accept",
        }),
      );
      const id = await eventually(
        async () =>
          (await rows("select id from app.work_sessions where project_id = $1", [host.projectId]))[0]?.id as
            | string
            | undefined,
      );
      expect(await followOf(id)).toMatchObject({ requester_user_id: samId, origin_event_id: t.eventId });
    } finally {
      await host.device.close();
    }
  });
});

describe("what the session asks is answered in the chat", () => {
  it("a permission they read and allowed is given once, and the session goes on", async () => {
    const { id } = await launched();
    const approvalId = await asks(id, "npm install left-pad");
    const [wake] = await wakes(id);
    expect(wake).toMatchObject({ workSession: { transition: "waiting_approval", pendingApprovals: 1 } });
    // The wake names no text of the session; the assistant reads it and asks with the exact request.
    expect(wake?.workSession.summary).not.toContain("left-pad");
    const read = await cell(
      { eventId: wake?.eventId },
      "/work-zone/sessions",
      { action: "get", workSessionId: id },
      null,
    );
    expect(read.read.approvals).toMatchObject([{ id: approvalId, summary: "npm install left-pad" }]);
    await replies(wake?.eventId, "La sesión quiere ejecutar `npm install left-pad`. ¿Lo permito?");

    const yes = await says("sí, que lo instale");
    const done = await cell(yes, "/work-zone/control", {
      action: "answer_approval",
      workSessionId: id,
      approvalId,
      decision: "once",
    });
    expect(done.consent).toMatch(/^applied;/u);
    expect(await decisionOf(approvalId)).toEqual({ status: "approved", decision: "once", decided_by: samId });
    expect((await device.command("approval.resolve", id)).payload).toMatchObject({
      approvalId,
      decision: "once",
    });
  });

  it("a request that only a colleague's words showed is never allowed by a message (ADR-0151)", async () => {
    const { id } = await launched();
    const approvalId = await asks(id, "npm install left-pad");
    const answer = { action: "answer_approval", workSessionId: id, approvalId, decision: "once" };
    const [wake] = await wakes(id);
    const [turn] = await rows("select origin_kind from app.agent_turns where event_id = $1", [wake?.eventId]);
    const shown = async () =>
      (await replies(wake?.eventId, "Quiere ejecutar `npm install left-pad`. ¿Lo permito?")).messageId;
    const words = (messageId: string, origin: string | null) =>
      su.query("update app.messages set origin_kind = $2 where id = $1", [messageId, origin]);
    const run = (origin: string) =>
      su.query("update app.agent_turns set origin_kind = $2 where event_id = $1", [wake?.eventId, origin]);

    // In the chat when the person writes, their words mark the whole turn: it cannot change a session at all.
    const first = await shown();
    await words(first, "person_request");
    const marked = await cell(await says("sí, que lo instale"), "/work-zone/control", answer);
    await words(first, null);
    expect(marked).toMatchObject({ ok: false, code: "not_in_turn", consent: null });

    // Nor do they prove anything by themselves: a message with their words, then one the agent wrote for them.
    const waits = { status: "proposed", consent: "card;outside_content" };
    const second = await shown();
    const yes = await says("sí, que lo instale");
    await words(second, "person_request");
    const byWords = await cell(yes, "/work-zone/control", answer);
    await words(second, null);
    expect(byWords).toMatchObject(waits);

    await shown();
    const again = await says("sí, que lo instale");
    await run("person_request");
    const byRun = await cell(again, "/work-zone/control", answer);
    await run(turn?.origin_kind as string);
    expect(byRun).toMatchObject(waits);
    expect((await decisionOf(approvalId)).status).toBe("pending");
  });

  it("one they were not shown waits for their tap on a card with the exact request", async () => {
    const { id } = await launched();
    const approvalId = await asks(id, "git push --force origin main");
    await wakes(id);
    const yes = await says("vale, sigue");
    const asked = await cell(yes, "/work-zone/control", {
      action: "answer_approval",
      workSessionId: id,
      approvalId,
      decision: "once",
    });
    expect(asked).toMatchObject({ status: "proposed", consent: "card;outside_content" });
    expect((await decisionOf(approvalId)).status).toBe("pending");
    const detail = await ok(sam.request("GET", `/api/v1/approvals/${asked.approvalId}`));
    expect(JSON.stringify(detail.view)).toContain("git push --force origin main");
    await ok(
      sam.request("POST", `/api/v1/approvals/${asked.approvalId}/decision`, {
        outcome: "approved",
        actionHash: detail.actionHash,
      }),
    );
    expect(await decisionOf(approvalId)).toMatchObject({ status: "approved", decision: "once" });
  });

  it.each([
    ["shortened by the runtime", `$ npm run build ${"x".repeat(80)}…`, []],
    ["shortened in the middle", "ask… $ npm run build", []],
    ["with files it does not name", "Edit src/a.ts (+1 more)", ["src/a.ts", "src/b.ts"]],
    ["that names a longer path", "Edit src/a.ts.bak", ["src/a.ts"]],
    ["with a file outside the text", "Edit src/a.ts", ["src/a.ts", "src/secrets.ts"]],
  ] as const)(
    "a request %s is never allowed by a message, however it was shown",
    async (_, summary, paths) => {
      const { id } = await launched();
      const approvalId = await asks(id, summary, [...paths]);
      const [wake] = await wakes(id);
      await replies(wake?.eventId, `La sesión pide:\n\`\`\`\n${summary}\n\`\`\`\n¿Lo permito?`);
      const answer = { action: "answer_approval", workSessionId: id, approvalId, decision: "once" };
      const out = await cell(await says("sí, adelante"), "/work-zone/control", answer);
      expect(out).toMatchObject({ status: "proposed", consent: "card;outside_content" });
      expect((await decisionOf(approvalId)).status).toBe("pending");
      // The card says what the text leaves out.
      const detail = await ok(sam.request("GET", `/api/v1/approvals/${out.approvalId}`));
      for (const path of paths) expect(JSON.stringify(detail.view.fields)).toContain(path);
    },
  );

  it.each([
    ["a secret", `$ deploy --token ghp_${"a1B2".repeat(9)}`, []],
    ["a secret the device masked", "$ deploy --token [REDACTED:github-token]", []],
    ["more files than fit", "Edit a (+1 more)", ["a".repeat(300), "b".repeat(300)]],
  ] as const)(
    "one with %s is allowed in the session only, and may be denied here",
    async (_, summary, paths) => {
      const { id } = await launched();
      const approvalId = await asks(id, "$ deploy");
      // As a device that did not mask it would have sent it.
      await su.query("update app.work_approvals set request = request || $2::jsonb where id = $1", [
        approvalId,
        JSON.stringify({ summary, paths }),
      ]);
      const answer = { action: "answer_approval", workSessionId: id, approvalId };
      const t = await says("sí");
      expect(await cell(t, "/work-zone/control", { ...answer, decision: "once" })).toMatchObject({
        ok: false,
        code: "protected_text",
      });
      const no = await cell(await says("no"), "/work-zone/control", { ...answer, decision: "deny" });
      expect(no.consent).toMatch(/^applied;/u);
    },
  );

  it("one about a path outside the project is allowed in the session only", async () => {
    const { id } = await launched();
    const approvalId = await asks(id, "$ npm test", ["~/other-project"]);
    const answer = { action: "answer_approval", workSessionId: id, approvalId, decision: "once" };
    expect(await cell(await says("sí"), "/work-zone/control", answer)).toMatchObject({
      ok: false,
      code: "protected_text",
    });
  });

  it("a no needs no more than the no, and a request already closed is said so", async () => {
    const { id } = await launched();
    const approvalId = await asks(id, "npm publish");
    await wakes(id);
    const no = await says("no, eso no");
    const answer = { action: "answer_approval", workSessionId: id, approvalId, decision: "deny" };
    expect((await cell(no, "/work-zone/control", answer)).consent).toMatch(/^applied;/u);
    expect(await decisionOf(approvalId)).toMatchObject({ status: "denied", decided_by: samId });
    expect(await cell(await says("¿seguro?"), "/work-zone/control", answer)).toMatchObject({
      ok: false,
      code: "approval_closed",
    });
    const other = await launched();
    expect(
      await cell(await says("no"), "/work-zone/control", { ...answer, workSessionId: other.id }),
    ).toMatchObject({ ok: false, code: "approval_closed" });
  });
});

it("only the person's own assistant follows, from their private chat", async () => {
  const bot = await ok(
    victor.request("POST", "/api/v1/agents", {
      name: "Atlas",
      username: "atlas",
      instructions: "You are Atlas.",
      modelProvider: "mock",
      modelId: "mock-1",
    }),
  );
  await su.query("update app.agents set status = 'ready' where id = $1", [bot.id]);
  const channel = await ok(victor.request("POST", "/api/v1/channels", { name: "eng", visibility: "public" }));
  await ok(victor.request("POST", `/api/v1/channels/${channel.id}/members`, { kind: "agent", id: bot.id }));
  await ok(victor.request("POST", `/api/v1/channels/${channel.id}/members`, { kind: "user", id: samId }));
  const msg = await ok(
    sam.request("POST", `/api/v1/conversations/${channel.id}/messages`, { body: "@atlas start it" }),
  );
  const eventId = await eventually(
    async () =>
      (await rows("select event_id from app.agent_turns where message_id = $1", [msg.id]))[0]?.event_id as
        | string
        | undefined,
  );
  const out = await raw("/work-zone/proposals", {
    eventId,
    agentId: bot.id,
    projectId,
    deviceId,
    prompt: "Look at the totals",
  });
  const detail = await ok(sam.request("GET", `/api/v1/approvals/${out.approvalId}`));
  await ok(
    sam.request("POST", `/api/v1/approvals/${out.approvalId}/decision`, {
      outcome: "approved",
      actionHash: detail.actionHash,
    }),
  );
  const [s] = await rows(
    "select p.work_session_id as id from app.work_zone_proposals p where p.agent_id = $1",
    [bot.id],
  );
  expect(s?.id).toBeTruthy();
  expect(await promptsOf(s?.id)).toHaveLength(1);
  expect(await followOf(s?.id)).toBeUndefined();
});
