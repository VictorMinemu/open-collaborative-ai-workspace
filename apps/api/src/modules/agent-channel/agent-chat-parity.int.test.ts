import { randomUUID } from "node:crypto";
import {
  AgentChannelEventTypes,
  AgentChannelWorkSessionStartResponse,
  AgentWorkSessionEvent,
  ApprovalDetail,
  type BotWorkZoneProfileInput,
  WorkSessionDetail,
} from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  createBotProfile,
  grantBotConsent,
  invite,
  pairDevice,
} from "../../testing-workzone";
import { conversationAudience, isOneHumanDm } from "./memory-files";

/**
 * 07.23-07 (D-02, D-16, AGS-02; research Q1 rows 16, 18-20, Q3): what makes a personal agent useful behaves in every
 * agent chat exactly as in its owner's DM. Long tasks run per chat (one active task per chat, so two chats run two at
 * once), each with its card, its continuations and its Stop in its own chat. Real PostgreSQL + Redis + pg-boss; workers
 * are off, so every job runs through `core.jobs.drain`.
 *
 * Cast: Víctor (admin); Sam (developer) owns the personal agent Nova and two agent chats with it besides their DM; Ana
 * (developer) is another member.
 *
 * Plan 07.23-09 makes `liveTurn` (claim.ts) accept a turn of an agent chat for every cell route; this plan runs in the
 * same wave and must not edit claim.ts. Until 09 lands, this file wraps `liveTurn` with exactly that rule: the stored
 * turn of THIS agent, in an agent chat, whose human still reads the chat through the resolver. A turn of any other kind
 * gets the real `liveTurn` unchanged. Once 09 is merged the wrapper never engages (the real `liveTurn` answers first)
 * and can be deleted.
 */
vi.mock("./claim", async (importOriginal) => {
  const real = await importOriginal<typeof import("./claim")>();
  const liveTurn: typeof real.liveTurn = async (tx, core, p) => {
    const turn = await real.liveTurn(tx, core, p);
    if (turn) return turn;
    const [row] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, p.eventId));
    if (!row || row.agentId !== p.agentId || row.conversationKind !== "agent_chat") return null;
    const { createConversationAccess } = await import("../chat");
    const reads = await createConversationAccess(core).isReadable(tx, row.userId, row.conversationId, {
      kinds: ["agent_chat"],
    });
    return reads ? row : null;
  };
  return { ...real, liveTurn };
});

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-parity-0123456789";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Json | null };

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let ana: TestClient;
let anaId: string;
let victorId: string;
let orgId: string;
let samId: string;
let novaId: string;
let dmId: string;
/** Sam's two agent chats with Nova. */
let c1: string;
let c2: string;
/** Sam's laptop and its one project (Work Zone, Task 2). */
let device: FakeDevice;
let deviceId: string;
let projectId: string;

const core = () => stack.built.core;

async function ok(res: Promise<Res> | Res, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: Res) => (r.body?.error as Json | undefined)?.code as string | undefined;

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

const rowsOf = async (q: string, args: unknown[] = []) => (await su.query(q, args)).rows as Json[];

/** The one `agent.mention.v1` delivered to Nova for `messageId`. */
async function deliveredFor(messageId: string): Promise<Json> {
  const rows = await rowsOf(
    `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
      and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3`,
    [`cell:${orgId}`, messageId, novaId],
  );
  expect(rows, `one delivered turn for message ${messageId}`).toHaveLength(1);
  return rows[0]?.payload as Json;
}

/** Sam writes `body` in `conversationId` (today's usage cleared first) and gets Nova's delivered turn. */
async function turnIn(conversationId: string, body = `please ${randomUUID().slice(0, 8)}`): Promise<Json> {
  await su.query("delete from app.agent_usage_daily");
  const msg = await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }));
  return deliveredFor(msg.id as string);
}

/** `ocw_task_start` on `event`'s turn. */
const startOn = (event: Json, goal = "Track the launch") =>
  cell("/tasks/start", { eventId: event.eventId, agentId: novaId, goal });

const taskRow = async (taskId: string) =>
  (await rowsOf("select * from app.bot_tasks where id = $1", [taskId]))[0] as Json;

/** The `agent.task.v1` events of one task, oldest first. */
const taskEvents = async (taskId: string) =>
  (
    await rowsOf(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.task.v1'
        and payload->'task'->>'taskId' = $2 order by seq`,
      [`cell:${orgId}`, taskId],
    )
  ).map((r) => r.payload as Json);

/** Every queued long-task job now, as if the 5 s gap had passed (the `drainTaskJobs` seam of testing-tasks.ts). */
async function drainTaskJobs(): Promise<number> {
  await su.query(
    "update app.bot_tasks set wake_at = now() where status = 'waiting' and wake_at <= now() + interval '6 seconds'",
  );
  await su.query(
    "update pgboss.job set start_after = now() where name like 'bot_task.%' and state in ('created', 'retry')",
  );
  return core().jobs.drain("bot_task.continue");
}

const historyTexts = (event: Json) => (event.threadHistory as Json[]).map((h) => h.text as string);

/** Every queued Work Zone wake now (the 3 s debounce is the job's `startAfter`; tests do not wait it out). */
async function drainWakes(): Promise<number> {
  await su.query(
    "update pgboss.job set start_after = now() where name = 'work_session.bot_sync' and state in ('created', 'retry')",
  );
  return core().jobs.drain("work_session.bot_sync");
}

/** The `agent.work_session.v1` events of one session, oldest first. */
const wakesOf = async (workSessionId: string) =>
  (
    await rowsOf(
      `select payload from app.stream_events where stream_id = $1 and type = $2
        and payload->'workSession'->>'workSessionId' = $3 order by seq`,
      [`cell:${orgId}`, AgentChannelEventTypes.workSession, workSessionId],
    )
  ).map((r) => r.payload as Json);

const statusOf = async (workSessionId: string) =>
  (await rowsOf("select status from app.work_sessions where id = $1", [workSessionId]))[0]?.status as string;

/** Nova's Work Zone profile on Sam's laptop (Sam, its owner, is the sponsor). */
const novaProfile = (): BotWorkZoneProfileInput => ({
  deviceId,
  runtime: "claude-code",
  projectIds: [projectId],
  defaultModel: "opus",
  allowedModels: [],
  defaultEffort: null,
  allowedEfforts: [],
  defaultContextWindow: null,
  allowedContextWindows: [],
  fastMode: "off",
  defaultMode: "default",
  maxMode: "acceptEdits",
  worktree: true,
  maxConcurrent: 10,
  promptsPerHour: 120,
  wakesPerSessionDay: 20,
  actOnOutsideContent: false,
});

/** Polls `read` until it returns a non-empty list (after-commit posts), at most 5 s. */
async function settledRows(read: () => Promise<Json[]>): Promise<Json[]> {
  for (let i = 0; i < 50; i++) {
    const rows = await read();
    if (rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, 100));
  }
  return read();
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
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
  victorId = setup.user.id;
  ({ client: sam, userId: samId } = await invite(stack, victor, "sam@example.test", "Sam Lee", "developer"));
  ({ client: ana, userId: anaId } = await invite(stack, victor, "ana@example.test", "Ana Gil", "developer"));
  await ok(victor.request("PUT", "/api/v1/bot-policy", { tasks: { maxRunning: 100 } }));

  const personal = await ok(sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  novaId = personal.agent.id;
  dmId = personal.dmId;
  await su.query("delete from app.agent_usage_daily");
  c1 = (await ok(sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan the Q1 launch" }))).chat
    .id;
  await su.query("delete from app.agent_usage_daily");
  c2 = (await ok(sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Weekend ideas" }))).chat.id;

  const paired = await pairDevice(stack, sam, "Sam's laptop");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(stack, sam, paired.token, {
    localId: "lp_notes",
    name: "notes-api",
  }));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 2;
  });
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

// ---------------------------------------------------------------- Task 1: long tasks per agent chat

describe("long tasks run per agent chat, exactly as in the DM (D-02, ADR-0042, research Q3)", () => {
  let task1: string;
  let task2: string;
  let start1: Json;
  let start2: Json;

  it("two agent chats and the DM run three tasks at once; a second start in the same chat is task_active", async () => {
    // Two turns in C1 before the bot starts: both are offered the start (as `tasks.int.test.ts` does in a thread).
    start1 = await turnIn(c1, "Keep working on the launch");
    const second = await turnIn(c1, "And one more thing");
    expect(start1.conversation).toMatchObject({ id: c1, kind: "agent_chat" });
    expect(start1.turn.tools).toContain("ocw_task_start");
    const r1 = await startOn(start1);
    expect(r1.body, JSON.stringify(r1.body)).toMatchObject({ ok: true });
    task1 = r1.body?.taskId as string;
    expect((await startOn(second)).body).toMatchObject({ ok: false, code: "task_active" });

    start2 = await turnIn(c2, "Keep collecting ideas");
    const r2 = await startOn(start2, "Collect weekend ideas");
    expect(r2.body, JSON.stringify(r2.body)).toMatchObject({ ok: true });
    task2 = r2.body?.taskId as string;

    // The DM, unchanged: its own task beside the chats', and the same refusal for a second start.
    const dmFirst = await turnIn(dmId, "Keep my notes tidy");
    const dmSecond = await turnIn(dmId, "And tidy the drafts too");
    expect((await startOn(dmFirst, "Tidy the notes")).body).toMatchObject({ ok: true });
    expect((await startOn(dmSecond, "Tidy the drafts")).body).toMatchObject({
      ok: false,
      code: "task_active",
    });

    const running = await rowsOf(
      "select conversation_id, thread_root_id from app.bot_tasks where agent_id = $1 and status in ('running', 'waiting')",
      [novaId],
    );
    expect(running).toHaveLength(3);
    expect(new Set(running.map((t) => t.conversation_id))).toEqual(new Set([c1, c2, dmId]));
    for (const t of running) expect(t.thread_root_id).toBeNull();
  });

  it("each task's card is a top-level message of its own chat", async () => {
    for (const [taskId, chat] of [
      [task1, c1],
      [task2, c2],
    ] as const) {
      const row = await taskRow(taskId);
      const [card] = await rowsOf(
        `select m.conversation_id, m.thread_id, c.kind from app.messages m
          join app.message_cards c on c.message_id = m.id where m.id = $1`,
        [row.card_message_id],
      );
      expect(card).toEqual({ conversation_id: chat, thread_id: null, kind: "task" });
    }
  });

  it("a continuation of C1's task is delivered in C1, flat on its card, with C1's history only", async () => {
    const cont = await cell("/tasks/continue", {
      eventId: start1.eventId,
      agentId: novaId,
      progress: "Listed the launch steps",
      nextStep: "Draft the checklist",
    });
    expect(cont.body, JSON.stringify(cont.body)).toMatchObject({ ok: true });
    const done = await cell(`/turns/${start1.eventId}/done`, { agentId: novaId, outcome: "replied" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await drainTaskJobs();

    const row = await taskRow(task1);
    expect(row).toMatchObject({ status: "running", turns_used: 2 });
    const [ev] = await taskEvents(task1);
    expect(ev).toMatchObject({
      conversation: { id: c1, kind: "agent_chat" },
      thread: { rootMessageId: row.card_message_id },
      message: { id: row.card_message_id, author: { id: samId } },
      task: { taskId: task1, reason: "continue" },
    });
    // The chat's whole history (flat, like the DM), never another chat's.
    const history = historyTexts(ev as Json);
    expect(history).toContain("Plan the Q1 launch");
    expect(history).toContain("Keep working on the launch");
    for (const text of [
      "Weekend ideas",
      "Keep collecting ideas",
      "Keep my notes tidy",
      "And tidy the drafts too",
    ]) {
      expect(history).not.toContain(text);
    }
    const [turn] = await rowsOf(
      "select conversation_id, conversation_kind, user_id, task_id from app.agent_turns where event_id = $1",
      [ev?.eventId],
    );
    expect(turn).toEqual({
      conversation_id: c1,
      conversation_kind: "agent_chat",
      user_id: samId,
      task_id: task1,
    });
  });

  it("a blocked finish in C2 posts its one end message top-level in C2, for Sam", async () => {
    const fin = await cell("/tasks/finish", {
      eventId: start2.eventId,
      agentId: novaId,
      summary: "Need a budget first",
      outcome: "blocked",
    });
    expect(fin.body, JSON.stringify(fin.body)).toMatchObject({ ok: true });
    const posted = await settledRows(() =>
      rowsOf(
        `select m.conversation_id, m.thread_id, m.body from app.messages m
          left join app.message_cards c on c.message_id = m.id
          where m.conversation_id = $1 and m.author_kind = 'agent' and c.message_id is null and m.body like '@%'`,
        [c2],
      ),
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ conversation_id: c2, thread_id: null });
    expect(posted[0]?.body).toContain("I need you to go on with this task.");
  });

  it("Sam stops C1's task from its card's route; another member gets 404; the DM's task keeps running", async () => {
    const byAna = (await ana.request("POST", `/api/v1/bot-tasks/${task1}/stop`)) as Res;
    expect(byAna.status).toBe(404);
    expect(codeOf(byAna)).toBe("task_not_found");
    expect((await taskRow(task1)).status).toBe("running");

    const bySam = (await sam.request("POST", `/api/v1/bot-tasks/${task1}/stop`)) as Res;
    expect(bySam.status, JSON.stringify(bySam.body)).toBe(200);
    expect(bySam.body).toEqual({ ok: true, status: "stopped" });
    expect(await taskRow(task1)).toMatchObject({
      status: "stopped",
      outcome: "stopped_by_person",
      stopped_by_user_id: samId,
    });
    const left = await rowsOf(
      "select conversation_id from app.bot_tasks where agent_id = $1 and status in ('running', 'waiting')",
      [novaId],
    );
    expect(left.map((t) => t.conversation_id)).toEqual([dmId]);
  });
});

// ---------------------------------------------------------------- Task 2: Work Zone from an agent chat

describe("a Work Zone session started from an agent chat reports back into that chat (D-02, research Q1 row 20)", () => {
  it("without a profile Nova proposes from C1: the card is top-level in C1, its origin reads as the DM's, only Sam may start it", async () => {
    const ev = await turnIn(c1, "please start a session on notes-api");
    expect(ev.turn.tools).toContain("ocw_start_work_zone");
    const r = await cell("/work-zone/proposals", {
      eventId: ev.eventId,
      agentId: novaId,
      projectId,
      deviceId,
      prompt: "Fix the failing notes test",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const approvalId = r.body?.approvalId as string;
    const [request] = await rowsOf(
      "select requested_for_user_id, card_message_id from app.approval_requests where id = $1",
      [approvalId],
    );
    expect(request?.requested_for_user_id).toBe(samId);
    const [card] = await rowsOf("select conversation_id, thread_id from app.messages where id = $1", [
      request?.card_message_id,
    ]);
    expect(card).toEqual({ conversation_id: c1, thread_id: null });

    // Sam reviews it as he would from his DM: the origin is his private chat with the bot (named like the DM's).
    const detail = ApprovalDetail.parse(await ok(sam.request("GET", `/api/v1/approvals/${approvalId}`)));
    expect(detail.view).toMatchObject({ type: "work_zone_proposal", origin: { kind: "dm", name: null } });
    // Nobody else sees it or starts it.
    expect((await ana.request("GET", `/api/v1/approvals/${approvalId}`)).status).toBe(404);
    const byAna = await ana.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
      outcome: "approved",
      actionHash: detail.actionHash,
    });
    expect(byAna.status).toBe(404);
    const [proposal] = await rowsOf(
      "select work_session_id from app.work_zone_proposals where event_id = $1",
      [ev.eventId],
    );
    expect(proposal).toEqual({ work_session_id: null });
  });

  it("with a profile Nova starts it from C1: card top-level in C1, the wake delivered in C1 as dm, the origin read as the DM's", async () => {
    await createBotProfile(sam, novaId, novaProfile());
    await grantBotConsent(sam, deviceId, novaId, { allowFullAccess: false });

    const ev = await turnIn(c1, "run the notes tests in a session");
    expect(ev.turn.tools).toContain("ocw_work_session_start");
    const r = await cell("/work-sessions/start", {
      eventId: ev.eventId,
      agentId: novaId,
      projectId,
      prompt: "Run the notes tests",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const body = AgentChannelWorkSessionStartResponse.parse(r.body);
    if (body.kind !== "started") throw new Error(`not started: ${JSON.stringify(body)}`);
    const id = body.workSessionId;
    const [bot] = await rowsOf(
      "select origin_conversation_id, card_message_id from app.bot_work_sessions where work_session_id = $1",
      [id],
    );
    expect(bot).toEqual({ origin_conversation_id: c1, card_message_id: body.cardMessageId });
    const [card] = await rowsOf("select conversation_id, thread_id from app.messages where id = $1", [
      body.cardMessageId,
    ]);
    expect(card).toEqual({ conversation_id: c1, thread_id: null });

    // The device runs it: started, idle, the start's own prompt, then that turn completes.
    const start = await device.command("session.start", id);
    device.ack(start.id);
    device.event(id, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `rt-${id}`,
      model: "opus",
      permissionMode: "default",
    });
    device.event(id, { type: "session.state", status: "idle" });
    const first = await device.command("prompt", id);
    device.ack(first.id);
    await eventually(async () => (await statusOf(id)) === "running");
    await drainWakes();
    expect(await wakesOf(id)).toEqual([]);
    device.emitTurn(id, { promptId: first.payload.promptId as string, text: "tests pass" });
    await eventually(async () => (await statusOf(id)) === "idle");
    await drainWakes();

    const wakes = await wakesOf(id);
    expect(wakes).toHaveLength(1);
    const wake = AgentWorkSessionEvent.parse({ ...wakes[0], seq: 1 });
    expect(wake.conversation).toMatchObject({ id: c1, kind: "agent_chat" });
    // Flat, like the DM: the wake names the card itself.
    expect(wake.thread.rootMessageId).toBe(body.cardMessageId);
    expect(wake.message.id).toBe(body.cardMessageId);
    expect(wake.message.author).toMatchObject({ kind: "user", id: samId });
    expect(wake.workSession).toMatchObject({ workSessionId: id, transition: "turn_done", status: "idle" });
    const [turn] = await rowsOf(
      "select conversation_id, conversation_kind, user_id from app.agent_turns where event_id = $1",
      [wake.eventId],
    );
    expect(turn).toEqual({ conversation_id: c1, conversation_kind: "agent_chat", user_id: samId });

    // Sam's way back from the session: his chat, named by its title, linked like the DM (the web opens an agent
    // chat's DM permalink in the Agent section, plan 25).
    const [chat] = await rowsOf("select title from app.agent_chats where conversation_id = $1", [c1]);
    const detail = WorkSessionDetail.parse(await ok(sam.request("GET", `/api/v1/work-sessions/${id}`)));
    expect(detail.origin).toMatchObject({
      conversationId: c1,
      kind: "dm",
      name: chat?.title,
      messageId: body.cardMessageId,
    });
  });
});

// ---------------------------------------------------------------- Task 3: one memory across the agent's chats

describe("the agent remembers across its chats: memory behaves in an agent chat as in the DM (D-02, ADR-0023)", () => {
  const memory = (route: string, ev: Json, extra: Json) =>
    cell(`/memory/${route}`, { eventId: ev.eventId, agentId: novaId, ...extra });

  it("a C1 turn is offered exactly the DM turn's memory tools, flags and personal files", async () => {
    const inChat = await turnIn(c1, "what do you remember?");
    const inDm = await turnIn(dmId, "what do you remember?");
    const memoryOf = (ev: Json) => ({
      tools: (ev.turn.tools as string[]).filter((t) => t.startsWith("ocw_memory_")),
      flags: Object.fromEntries(
        Object.entries(ev.turn.toolFlags as Json).filter(([t]) => t.startsWith("ocw_memory_")),
      ),
      files: ev.turn.memoryFiles,
    });
    expect(memoryOf(inChat).tools).toEqual([
      "ocw_memory_save",
      "ocw_memory_list",
      "ocw_memory_read",
      "ocw_memory_write",
      "ocw_memory_propose",
    ]);
    expect(memoryOf(inChat)).toEqual(memoryOf(inDm));
  });

  it("Nova writes its personal memory from C1 as from the DM, and reads the same file from C2 and from the DM", async () => {
    const write = await memory("write", await turnIn(c1, "remember I like green tea"), {
      scope: "personal",
      path: "MEMORY.md",
      mode: "append",
      content: "- likes green tea",
    });
    expect(write.body).toEqual({ fileId: expect.any(String), version: expect.any(Number) });
    const [rev] = await rowsOf(
      "select author_kind, author_id, on_behalf_of_user_id, op from app.memory_file_revisions where file_id = $1 and version = $2",
      [write.body?.fileId, write.body?.version],
    );
    expect(rev).toEqual({
      author_kind: "agent",
      author_id: novaId,
      on_behalf_of_user_id: samId,
      op: "append",
    });

    const fromC2 = await turnIn(c2, "what do I drink?");
    const listed = await memory("list", fromC2, { scope: "personal" });
    expect(((listed.body?.files ?? []) as Json[]).map((f) => f.path)).toContain("MEMORY.md");
    const read = await memory("read", fromC2, { scope: "personal", path: "MEMORY.md" });
    expect(read.body?.file?.content).toContain("- likes green tea");
    // The shared memory reaches every chat's turn, the DM's too.
    for (const ev of [fromC2, await turnIn(dmId, "and here?")]) {
      expect(JSON.stringify(ev.turn.memoryFiles)).toContain("- likes green tea");
    }
  });

  it("ocw_memory_save from C1 saves a note for Sam as from the DM", async () => {
    const saved = await cell("/memories", {
      eventId: (await turnIn(c1, "note that I prefer mornings")).eventId,
      agentId: novaId,
      text: "Sam prefers mornings",
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ memoryId: expect.any(String), created: true });
    const listed = await ok(sam.request("GET", `/api/v1/agents/${novaId}/memories`));
    expect(JSON.stringify(listed.items)).toContain("Sam prefers mornings");
  });

  it("from C1 a shared write is own_scope_only and becomes a proposal, its card in C1; personal memory may be proposed there too", async () => {
    const orgScope = ((await ok(sam.request("GET", "/api/v1/memory/scopes"))).scopes as Json[]).find(
      (s) => s.kind === "org",
    )?.id as string;
    expect(orgScope).toEqual(expect.any(String));
    const ev = await turnIn(c1, "share the launch date with everyone");
    const shared = await memory("write", ev, {
      scope: orgScope,
      path: "launch.md",
      mode: "replace",
      content: "# Launch\nMarch 3\n",
    });
    expect(shared.body).toEqual({ refused: "own_scope_only" });
    const proposed = await memory("propose", ev, {
      scope: orgScope,
      path: "launch.md",
      op: "create",
      content: "# Launch\nMarch 3\n",
    });
    expect(proposed.body).toMatchObject({ approvalId: expect.any(String) });
    const [request] = await rowsOf("select card_message_id from app.approval_requests where id = $1", [
      proposed.body?.approvalId,
    ]);
    const [card] = await rowsOf("select conversation_id, thread_id from app.messages where id = $1", [
      request?.card_message_id,
    ]);
    expect(card).toEqual({ conversation_id: c1, thread_id: null });

    const personal = await memory("propose", ev, {
      scope: "personal",
      path: "launch.md",
      op: "create",
      content: "# My launch notes\n",
    });
    expect(personal.body).toMatchObject({ approvalId: expect.any(String) });
  });

  it("only a private bot chat counts as one person's chat: a group DM and a channel never do (T-07.23-07-01)", async () => {
    const group = (
      await ok(
        sam.request("POST", "/api/v1/dms", {
          participants: [
            { kind: "user", id: anaId },
            { kind: "user", id: victorId },
          ],
        }),
      )
    ).id as string;
    const channel = (
      await ok(victor.request("POST", "/api/v1/channels", { name: "launch", visibility: "private" }))
    ).id as string;
    await ok(victor.request("POST", `/api/v1/channels/${channel}/members`, { kind: "user", id: samId }));
    const facts = await core().db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
      const of = async (id: string) => ({
        oneHuman: await isOneHumanDm(tx, id, samId),
        audience: await conversationAudience(tx, { conversationId: id }),
      });
      return { c1: await of(c1), dm: await of(dmId), group: await of(group), channel: await of(channel) };
    });
    expect(facts.c1).toEqual({ oneHuman: true, audience: { userIds: [samId], unbounded: false } });
    expect(facts.dm).toEqual({ oneHuman: true, audience: { userIds: [samId], unbounded: false } });
    expect(facts.group.oneHuman).toBe(false);
    expect(facts.group.audience).toEqual({ userIds: [samId, anaId, victorId].sort(), unbounded: false });
    expect(facts.channel.oneHuman).toBe(false);
    expect(facts.channel.audience).toEqual({ userIds: [samId, victorId].sort(), unbounded: false });
  });
});
