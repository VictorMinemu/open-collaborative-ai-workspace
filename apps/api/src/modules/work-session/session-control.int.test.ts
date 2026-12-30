import {
  AgentCard,
  AgentChannelWorkZoneControlResponse,
  AgentChannelWorkZoneSessionsResponse,
  ApprovalDetail,
  CHAT_CONSENT_HEADER,
  formatChatConsent,
  WORK_SESSION_GRAINS as G,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { useTestWeb } from "../../testing-web";
import { deviceBarrier, grantSessionActions, submitPrompt } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  invite,
  pairDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0129: a personal agent reads and governs its owner's existing Work Zone sessions from their private chat. Every
 * change is one approval the owner decides, applied by the code behind the Work Zone's own buttons; only stopping
 * their own turn is immediate. Real PostgreSQL + Redis and a fake device.
 */

const CELL_TOKEN = "ocw-test-cell-token-session-control-0123456789";
// Assembled so no secret scanner reads a fixture as a real key.
const SECRET = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;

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
let projectId: string;
const webFixture = useTestWeb();

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>) {
  const r = await res;
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function cell(path: string, body: unknown, consent?: string): Promise<Json> {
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
  if (res.status !== 200) throw new Error(`cell ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

async function freshTurn(text = "look after my sessions"): Promise<string> {
  await finishFixtureTurns(stack, su, dmId);
  await su.query("delete from app.agent_usage_daily");
  const msg = await ok(sam.request("POST", `/api/v1/conversations/${dmId}/messages`, { body: text }));
  return eventually(async () => {
    const { rows } = await su.query(
      "select payload from app.stream_events where type = 'agent.mention.v1' and payload->'message'->>'id' = $1",
      [msg.id],
    );
    return rows[0]?.payload.eventId as string | undefined;
  });
}

const zone = async (eventId: string, body: Json) =>
  AgentChannelWorkZoneSessionsResponse.parse(
    await cell("/work-zone/sessions", { eventId, agentId: botId, ...body }),
  ) as Json;
const control = async (eventId: string, body: Json, allowed = false) =>
  AgentChannelWorkZoneControlResponse.parse(
    await cell(
      "/work-zone/control",
      { eventId, agentId: botId, ...body },
      allowed ? formatChatConsent({ eventId, message: "current", scope: "once" }) : undefined,
    ),
  ) as Json;
const read = async (workSessionId: string) => zone(await freshTurn(), { action: "get", workSessionId });

const detail = async (id: string, as = sam) =>
  ApprovalDetail.parse(await ok(as.request("GET", `/api/v1/approvals/${id}`)));
async function approve(id: string) {
  const { actionHash } = await detail(id);
  await ok(sam.request("POST", `/api/v1/approvals/${id}/decision`, { outcome: "approved", actionHash }));
  return detail(id);
}
/** Proposes in a new turn, checks the state did not move, and approves. */
async function change(body: Json) {
  const out = await control(await freshTurn(), body);
  expect(out).toMatchObject({ ok: true, action: body.action, status: "proposed" });
  return approve(out.approvalId);
}
const session = async (id: string) => (await ok(sam.request("GET", `/api/v1/work-sessions/${id}`))) as Json;
const audits = async (action: string) =>
  (
    await su.query(
      "select actor_kind, agent_id, user_id, result, metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at",
      [action, orgId],
    )
  ).rows as Json[];

/** Sam's session, its first turn running on the device. */
async function running() {
  const id = await startSession(sam, device, projectId, { title: "Billing work" });
  const promptId = await submitPrompt(sam, id);
  device.ack((await device.command("prompt", id)).id);
  device.event(id, { type: "prompt.started", promptId });
  await deviceBarrier(device);
  return { id, promptId };
}
async function finish(id: string, promptId: string) {
  device.event(id, {
    type: "prompt.completed",
    promptId,
    interrupted: false,
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  await deviceBarrier(device);
}

beforeAll(async () => {
  stack = await startTestStack({
    env: { ...webFixture.env(), OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" },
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
  ({ device, projectId } = await connectWithProject(
    stack,
    sam,
    paired.token,
    { localId: "lp_billing", name: "billing-api" },
    { steer: 1, controlTargets: 1, personalSetup: 1 },
  ));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  await deviceBarrier(device);
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

it("offers both tools only in the owner's private chat", async () => {
  const eventId = await freshTurn();
  const { rows } = await su.query("select tools, tool_flags from app.agent_turns where event_id = $1", [
    eventId,
  ]);
  expect(rows[0].tools).toEqual(expect.arrayContaining(["ocw_work_zone_read", "ocw_work_zone_control"]));
  expect(rows[0].tool_flags.ocw_work_zone_control).toEqual({ untrustedOutput: false, sideEffecting: true });
});

it("lists and reads a session, redacted, and marks the turn", async () => {
  const { id } = await running();
  device.event(id, {
    type: "assistant.message",
    messageId: "m1",
    text: `The token is ${SECRET} in /Users/sam/private/repo`,
  });
  await deviceBarrier(device);
  const eventId = await freshTurn();
  const listed = await zone(eventId, { action: "list", search: "BILLING" });
  expect(listed.sessions.find((s: Json) => s.workSessionId === id)).toMatchObject({
    project: "billing-api",
    device: { name: "MacBook Pro", online: true },
    status: "running",
    mine: true,
  });
  expect((await zone(eventId, { action: "list", search: "no such thing" })).sessions).toEqual([]);

  const out = await zone(eventId, { action: "get", workSessionId: id });
  expect(out).toMatchObject({ ok: true, session: { workSessionId: id }, prompts: [{ status: "running" }] });
  expect(out.can).toEqual(expect.arrayContaining(["interrupt", "settings", "rename", "archive"]));
  expect(JSON.stringify(out)).not.toContain(SECRET);
  expect(JSON.stringify(out)).not.toContain("/Users/sam");
  expect(out.settings.permissionModes).not.toContain("fullAccess");
  const { rows } = await su.query(
    "select tainted, session_output_read from app.agent_turns where event_id = $1",
    [eventId],
  );
  expect(rows[0]).toEqual({ tainted: false, session_output_read: true });
  // Reading it does not stop the agent from proposing what the person asked for.
  expect(await control(eventId, { action: "rename", workSessionId: id, title: "Totals" })).toMatchObject({
    status: "proposed",
  });
});

it("never offers to queue behind a running turn without that right", async () => {
  const denials: Json[] = [];
  for (const permission of [G.QUEUE, G.STEER])
    denials.push(
      await ok(
        victor.request("POST", "/api/v1/permission-rules", {
          effect: "deny",
          permission,
          subjectKind: "user",
          subjectId: samId,
        }),
      ),
    );
  const { id } = await running();
  const out = await control(await freshTurn(), { action: "prompt", workSessionId: id, text: "Next" });
  expect(out).toMatchObject({ ok: false, code: "not_allowed" });
  expect((await read(id)).can).not.toContain("prompt");
  for (const { id } of denials) await ok(victor.request("DELETE", `/api/v1/permission-rules/${id}`));
  expect((await read(id)).can).toContain("prompt");
  // From here on Sam may also reorder and cancel anyone's messages.
  await grantSessionActions(victor, samId, [G.STEER, G.QUEUE, G.REORDER_QUEUE, G.CANCEL]);
  expect((await read(id)).can).toContain("prompt");
});

it("sends a prompt only after approval, as the person and proposed by their agent", async () => {
  const { id, promptId } = await running();
  const eventId = await freshTurn();
  const body = { action: "prompt", workSessionId: id, text: "Now add a test" };
  const out = await control(eventId, body);
  expect(out).toMatchObject({ ok: true, status: "proposed" });
  expect(await control(eventId, body)).toEqual(out);
  expect((await session(id)).prompts).toHaveLength(1);

  const review = await detail(out.approvalId);
  expect(review).toMatchObject({
    kind: "work_zone.change",
    viewerCan: ["decide"],
    view: { type: "fields", sessionChange: { action: "prompt", proposed: "Now add a test" } },
  });
  const { rows } = await su.query("select card_message_id from app.approval_requests where id = $1", [
    out.approvalId,
  ]);
  const card = AgentCard.parse(await ok(sam.request("GET", `/api/v1/cards/${rows[0].card_message_id}`)));
  expect(card.fields).toContainEqual({ label: "Prompt", value: "Now add a test" });
  expect(card.actions[0]).toMatchObject({ kind: "approve" });
  expect((await victor.request("GET", `/api/v1/approvals/${out.approvalId}`)).status).toBe(404);

  expect((await approve(out.approvalId)).status).toBe("applied");
  const queued = (await session(id)).prompts.find((p: Json) => p.id !== promptId);
  expect(queued).toMatchObject({
    body: "Now add a test",
    status: "queued",
    authorUserId: samId,
    proposedBy: { agentId: botId },
  });
  expect(await control(eventId, body)).toMatchObject({ ok: false, code: "already_decided" });
  const [audit] = (await audits("work_zone.change_proposed")).slice(-1);
  expect(audit).toMatchObject({ actor_kind: "agent", agent_id: botId, user_id: samId });
  expect(JSON.stringify(audit)).not.toContain("add a test");
});

it("steers and replaces the bound turn, and never a later one", async () => {
  const { id, promptId } = await running();
  expect(
    await change({ action: "prompt", workSessionId: id, text: "Use cents", delivery: "steer" }),
  ).toMatchObject({ status: "applied" });
  const steer = await device.command("prompt", id);
  expect((steer.payload as Json).text ?? JSON.stringify(steer.payload)).toContain("Use cents");
  device.ack(steer.id);
  const joined = (await session(id)).prompts.find((p: Json) => p.body === "Use cents");
  device.event(id, { type: "prompt.steered", promptId: joined.id, intoPromptId: promptId });
  await deviceBarrier(device);

  expect(
    await change({ action: "prompt", workSessionId: id, text: "Start over", delivery: "interrupt" }),
  ).toMatchObject({ status: "applied" });
  expect((await device.command("interrupt", id)).payload).toMatchObject({ controlTarget: { promptId } });

  const other = await running();
  const late = await control(await freshTurn(), {
    action: "prompt",
    workSessionId: other.id,
    text: "Too late",
    delivery: "steer",
  });
  await finish(other.id, other.promptId);
  expect(await approve(late.approvalId)).toMatchObject({ status: "failed", resultCode: "turn_changed" });
  expect((await session(other.id)).prompts).toHaveLength(1);
});

it("stops the owner's own turn at once, but asks after outside content", async () => {
  const { id, promptId } = await running();
  const eventId = await freshTurn();
  await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
  const asked = await control(eventId, { action: "interrupt", workSessionId: id });
  expect(asked).toMatchObject({ status: "proposed" });
  expect(JSON.stringify((await detail(asked.approvalId)).view)).toContain("outside content");
  expect(device.pending("interrupt").filter((c) => c.sessionId === id)).toHaveLength(0);

  const clean = await freshTurn();
  expect(await control(clean, { action: "interrupt", workSessionId: id })).toEqual({
    ok: true,
    action: "interrupt",
    status: "requested",
  });
  expect((await device.command("interrupt", id)).payload).toMatchObject({ controlTarget: { promptId } });
  expect(await control(clean, { action: "interrupt", workSessionId: id })).toMatchObject({
    ok: false,
    code: "interrupt_pending",
  });
  expect((await audits("work_zone.interrupt_requested")).at(-1)).toMatchObject({ agent_id: botId });
});

it("edits, moves and cancels waiting prompts at the version it read", async () => {
  const { id } = await running();
  for (const body of ["one", "two"])
    await ok(
      sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
        body,
        requestedMode: "queue",
        operationId: crypto.randomUUID(),
      }),
    );
  const [one, two] = (await read(id)).prompts.filter((p: Json) => p.status === "queued");
  expect(two.can).toEqual(["edit_prompt", "cancel_prompt", "run_next"]);
  const at = (p: Json) => ({ workSessionId: id, promptId: p.promptId, expectedVersion: p.version });
  const edited = await control(await freshTurn(), { action: "edit_prompt", ...at(one), text: "ONE" });
  expect((await detail(edited.approvalId)).view).toMatchObject({
    sessionChange: { current: "one", proposed: "ONE" },
  });
  const stale = await control(await freshTurn(), { action: "cancel_prompt", ...at(one) });
  expect((await approve(edited.approvalId)).status).toBe("applied");
  expect(await approve(stale.approvalId)).toMatchObject({ status: "failed", resultCode: "version_conflict" });

  expect((await change({ action: "run_next", ...at(two) })).status).toBe("applied");
  let queue = (await read(id)).prompts.filter((p: Json) => p.status === "queued");
  expect(queue.map((p: Json) => p.text)).toEqual(["two", "ONE"]);
  expect((await change({ action: "cancel_prompt", ...at(queue[1]) })).status).toBe("applied");
  queue = (await read(id)).prompts.filter((p: Json) => p.status === "queued");
  expect(queue.map((p: Json) => p.text)).toEqual(["two"]);

  const tainted = await freshTurn();
  await su.query("update app.agent_turns set tainted = true where event_id = $1", [tainted]);
  expect(await control(tainted, { action: "edit_prompt", ...at(queue[0]), text: "x" })).toMatchObject({
    code: "tainted",
  });
});

it("a waiting prompt the bot rewrote runs without the owner's own agent setup (ADR-0135)", async () => {
  const { id, promptId } = await running();
  for (const body of ["one", "two"])
    await ok(
      sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
        body,
        requestedMode: "queue",
        operationId: crypto.randomUUID(),
      }),
    );
  const [one] = (await read(id)).prompts.filter((p: Json) => p.status === "queued");
  const at = { workSessionId: id, promptId: one.promptId, expectedVersion: one.version };
  expect((await change({ action: "edit_prompt", ...at, text: "ONE" })).status).toBe("applied");
  await finish(id, promptId);
  const rewritten = await device.command("prompt", id);
  expect(rewritten.payload).toMatchObject({ promptId: one.promptId, text: "ONE" });
  expect(rewritten.payload).not.toHaveProperty("personalSetup");
  device.ack(rewritten.id);
  device.event(id, { type: "prompt.started", promptId: one.promptId });
  await finish(id, one.promptId);
  const own = await device.command("prompt", id);
  expect(own.payload).toMatchObject({ text: "two", personalSetup: true });
  device.ack(own.id);
  device.event(id, { type: "prompt.started", promptId: own.payload.promptId as string });
  await finish(id, own.payload.promptId as string);
});

it("changes settings without ever raising the permission mode", async () => {
  const { id, promptId } = await running();
  await finish(id, promptId);
  for (const permissionMode of ["acceptEdits", "auto", "fullAccess"])
    expect(
      await control(await freshTurn(), { action: "settings", workSessionId: id, permissionMode }),
    ).toMatchObject({ ok: false, code: "mode_not_raised" });
  const { settings } = await read(id);
  const model = settings.models.find((m: Json) => m.id !== "default").id;
  expect(
    (await change({ action: "settings", workSessionId: id, permissionMode: "plan", model })).status,
  ).toBe("applied");
  expect((await session(id)).session).toMatchObject({ permissionMode: "plan", model });
  const audit = (await audits("work_session.settings_changed")).at(-1);
  expect(audit).toMatchObject({ user_id: samId, metadata: { source: "agent" } });
  const { rows } = await su.query("select count(*)::int as n from app.work_sessions where id = $1", [id]);
  expect(rows[0].n).toBe(1);
  expect(
    await control(await freshTurn(), { action: "settings", workSessionId: id, model: "no-such-model" }),
  ).toMatchObject({ ok: false, code: "settings_unavailable" });
});

it("renames, settles, reopens and archives", async () => {
  const { id, promptId } = await running();
  await finish(id, promptId);
  expect((await change({ action: "rename", workSessionId: id, title: "Invoice totals" })).status).toBe(
    "applied",
  );
  expect((await session(id)).session.title).toBe("Invoice totals");
  expect((await change({ action: "settle", workSessionId: id })).status).toBe("applied");
  expect((await read(id)).can).toContain("reopen");
  expect(await control(await freshTurn(), { action: "settle", workSessionId: id })).toMatchObject({
    code: "no_change",
  });
  expect((await change({ action: "reopen", workSessionId: id })).status).toBe("applied");
  expect((await change({ action: "archive", workSessionId: id })).status).toBe("applied");
  const eventId = await freshTurn();
  const ids = async (archived: boolean) =>
    (await zone(eventId, { action: "list", archived })).sessions.map((s: Json) => s.workSessionId);
  expect(await ids(false)).not.toContain(id);
  expect(await ids(true)).toContain(id);
  expect((await zone(eventId, { action: "get", workSessionId: id })).can).toEqual([]);
  expect(await control(eventId, { action: "prompt", workSessionId: id, text: "again" })).toMatchObject({
    code: "session_archived",
  });
});

it("refuses commands, secrets, other people's sessions and a chat that is not the owner's", async () => {
  const { id } = await running();
  const say = async (text: string) =>
    (await control(await freshTurn(), { action: "prompt", workSessionId: id, text })).code;
  expect(await say("/model opus")).toBe("slash_command");
  expect(await say(`use ${SECRET}`)).toBe("protected_text");
  expect(await say("hid\u200Bden")).toBe("protected_text");

  // Víctor's personal session on his own device does not exist for Sam's agent.
  const paired = await pairDevice(stack, victor, "Server");
  const theirs = await connectWithProject(stack, victor, paired.token, {
    localId: "lp_x",
    name: "secret-api",
  });
  theirs.device.capabilities([CLAUDE_CATALOG], false);
  await deviceBarrier(theirs.device);
  const hidden = await ok(
    victor.request("POST", "/api/v1/work-sessions", {
      projectId: theirs.projectId,
      deviceId: paired.deviceId,
      runtime: "claude-code",
      prompt: "private work",
    }),
  );
  const eventId = await freshTurn();
  expect((await zone(eventId, { action: "list", search: "secret-api" })).sessions).toEqual([]);
  expect(await zone(eventId, { action: "get", workSessionId: hidden.id })).toMatchObject({
    code: "not_found",
  });
  expect(await control(eventId, { action: "archive", workSessionId: hidden.id })).toMatchObject({
    code: "not_found",
  });
  expect(JSON.stringify((await audits("work_zone.change_refused")).at(-1))).not.toContain(hidden.id);
  await theirs.device.close();

  // A bot's continuation in the same chat is not the owner asking.
  await su.query("update app.agent_turns set origin_ref = gen_random_uuid() where event_id = $1", [eventId]);
  expect(await zone(eventId, { action: "list" })).toMatchObject({ ok: false, code: "not_in_turn" });
});

it("keeps at most ten changes waiting", async () => {
  const { id } = await running();
  let made = 0;
  for (;;) {
    const out = await control(await freshTurn(), { action: "rename", workSessionId: id, title: `T${made}` });
    if (!out.ok) {
      expect(out.code).toBe("too_many_pending");
      break;
    }
    expect(++made).toBeLessThanOrEqual(10);
  }
  await su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
});

describe("a yes in the chat to an order the card cuts (ADR-0171)", () => {
  // Cards of the tests above still wait in this chat.
  beforeEach(async () => {
    await su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  });
  // Over the 500 characters a card shows.
  const order =
    `Investigate the billing totals. ${"Check each invoice and write down what you find. ".repeat(14)}`.trim();
  const says = async (text: string, approvalId?: string) => {
    const eventId = await freshTurn(text);
    return (await cell("/approvals/answer", {
      eventId,
      agentId: botId,
      outcome: "approved",
      ...(approvalId ? { approvalId } : {}),
    })) as Json;
  };
  const shows = (body: string) =>
    stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      stack.built.core.chatAgent.postAgentMessageIn(tx, {
        agentId: botId,
        conversationId: dmId,
        threadRootId: null,
        body,
        idempotencyKey: crypto.randomUUID(),
      }),
    );
  const sent = async (id: string) =>
    (await session(id)).prompts.filter((p: Json) => p.body === order).length as number;
  /** The chat read something outside Tandem some turns ago. */
  const readOutside = async () =>
    void (await su.query("update app.agent_turns set tainted = true where event_id = $1", [
      await freshTurn("read that page"),
    ]));
  const waiting = async (id: string, eventId?: string) => {
    const out = await control(eventId ?? (await freshTurn("prepare it")), {
      action: "prompt",
      workSessionId: id,
      text: order,
    });
    expect(out).toMatchObject({ ok: true, status: "proposed" });
    return out.approvalId as string;
  };

  it("sends it after outside content reached the chat, as permission given with the call would", async () => {
    const { id } = await running();
    await readOutside();
    const approvalId = await waiting(id);
    expect(await says("you have my permission to start it", approvalId)).toMatchObject({
      ok: true,
      status: "applied",
    });
    expect(await sent(id)).toBe(1);
  });

  it("in a session nobody watches, the person must have read the order: the agent is told how", async () => {
    const { id } = await running();
    await su.query("update app.work_sessions set permission_mode = 'auto' where id = $1", [id]);
    await readOutside();
    const unread = await waiting(id);
    const refused = await says("you have my permission");
    expect(refused).toMatchObject({ ok: false, code: "review_needed" });
    expect(refused.sentence).toContain("whole text");
    expect(await sent(id)).toBe(0);

    // The agent writes it, the person agrees, and the same call runs. The card that waited closes with it.
    await shows(`This is the order:\n\n${order}\n\nShall I send it?`);
    const yes = await freshTurn("yes");
    expect(await control(yes, { action: "prompt", workSessionId: id, text: order }, true)).toMatchObject({
      ok: true,
    });
    expect(await sent(id)).toBe(1);
    expect((await detail(unread)).status).not.toBe("pending");
  });

  it("a yes right after the agent wrote the whole order under the card sends it", async () => {
    const { id } = await running();
    await su.query("update app.work_sessions set permission_mode = 'auto' where id = $1", [id]);
    await readOutside();
    await waiting(id);
    await shows(`The order waits on its card:\n\n${order}`);
    expect(await says("go ahead")).toMatchObject({ ok: true, status: "applied" });
    expect(await sent(id)).toBe(1);
  });

  it("an order written in the turn that read outside content needs the person to have read it", async () => {
    const { id } = await running();
    const eventId = await freshTurn("read that page and prepare it");
    await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
    await waiting(id, eventId);
    expect(await says("go ahead")).toMatchObject({ ok: false, code: "review_needed" });
    expect(await sent(id)).toBe(0);
  });

  it.each(["default", "auto"])(
    "running a waiting prompt next, asked for after outside content, needs that prompt read (%s)",
    async (mode) => {
      const { id } = await running();
      await su.query("update app.work_sessions set permission_mode = $2 where id = $1", [id, mode]);
      for (const body of ["first", order])
        await ok(
          sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
            body,
            requestedMode: "queue",
            operationId: crypto.randomUUID(),
          }),
        );
      const queued = async () =>
        (await read(id)).prompts.filter((p: Json) => p.status === "queued") as Json[];
      const last = (await queued()).at(-1) as Json;
      await readOutside();
      const asking = await freshTurn("tidy the queue");
      // In a session nobody watches the older reading is enough. Otherwise the asking turn itself read outside.
      if (mode === "default")
        await su.query("update app.agent_turns set tainted = true where event_id = $1", [asking]);
      const out = await control(asking, {
        action: "run_next",
        workSessionId: id,
        promptId: last.promptId,
        expectedVersion: last.version,
      });
      expect(out).toMatchObject({ ok: true, status: "proposed" });
      expect(await says("go ahead", out.approvalId)).toMatchObject({ ok: false, code: "review_needed" });
      expect((await queued()).at(-1)?.promptId).toBe(last.promptId);
    },
  );

  it("nor does permission given with the call run a waiting prompt nobody read; once read, it does", async () => {
    const { id } = await running();
    await su.query("update app.work_sessions set permission_mode = 'auto' where id = $1", [id]);
    for (const body of ["first", order])
      await ok(
        sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
          body,
          requestedMode: "queue",
          operationId: crypto.randomUUID(),
        }),
      );
    const queued = async () => (await read(id)).prompts.filter((p: Json) => p.status === "queued") as Json[];
    const last = (await queued()).at(-1) as Json;
    const runNext = {
      action: "run_next",
      workSessionId: id,
      promptId: last.promptId,
      expectedVersion: last.version,
    };
    await readOutside();
    expect(await control(await freshTurn("run the last one now"), runNext, true)).toMatchObject({
      ok: true,
      status: "proposed",
    });
    expect((await queued()).at(-1)?.promptId).toBe(last.promptId);

    await shows(`This is the waiting prompt:\n\n${order}\n\nShall I run it?`);
    expect(await control(await freshTurn("yes"), runNext, true)).toMatchObject({ ok: true });
    expect((await queued())[0]?.promptId).toBe(last.promptId);
  });

  it("a change without a text, asked for in a turn that read outside content, stays on its review", async () => {
    const { id } = await running();
    const eventId = await freshTurn("read that page and archive it");
    await su.query("update app.agent_turns set tainted = true where event_id = $1", [eventId]);
    const out = await control(eventId, { action: "archive", workSessionId: id });
    expect(out).toMatchObject({ ok: true, status: "proposed" });
    expect(await says("go ahead", out.approvalId)).toMatchObject({ ok: false, code: "review_needed" });
    expect((await detail(out.approvalId)).status).toBe("pending");
  });

  it("two waiting cards still need the person to choose on them", async () => {
    const { id } = await running();
    await readOutside();
    const eventId = await freshTurn("prepare both");
    const first = await waiting(id, eventId);
    await control(eventId, { action: "rename", workSessionId: id, title: "Other" });
    expect(await says("yes", first)).toMatchObject({ ok: false, code: "review_needed" });
    expect(await sent(id)).toBe(0);
  });
});

it("checks the person's rights again when the change is applied", async () => {
  const { id } = await running();
  const out = await control(await freshTurn(), { action: "rename", workSessionId: id, title: "Later" });
  const { actionHash } = await detail(out.approvalId);
  await ok(
    victor.request("POST", "/api/v1/permission-rules", {
      effect: "deny",
      permission: "work_session.configure",
      subjectKind: "user",
      subjectId: samId,
    }),
  );
  await ok(
    sam.request("POST", `/api/v1/approvals/${out.approvalId}/decision`, {
      outcome: "approved",
      actionHash,
    }),
  );
  expect(await detail(out.approvalId)).toMatchObject({ status: "failed", resultCode: "not_allowed" });
  expect((await session(id)).session.title).not.toBe("Later");
  expect(await control(await freshTurn(), { action: "rename", workSessionId: id, title: "X" })).toMatchObject(
    {
      code: "not_allowed",
    },
  );
});
