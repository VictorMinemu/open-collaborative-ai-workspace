import { randomUUID } from "node:crypto";
import {
  ClientFrame,
  EventTypes,
  WORK_SESSION_GRAINS as G,
  PromptControlTarget,
  REPLAY_LIMIT,
  WorkSessionEventPayload,
} from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { DeviceToServerFrame } from "@ocw/protocol";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { FakeDevice } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { readBotWorkSession, readSessionForPerson } from "./bot-read";

let stack: TestStack;
let owner: TestClient;
let db: pg.Client;
let world: Awaited<ReturnType<typeof workSessionCore>>;
let device: FakeDevice;
const terminal = "work_session.terminal";
const origin = "claude-code";
type Subscriber = Awaited<ReturnType<typeof subscribeTopic>>;
const output = (sub: Subscriber) => sub.frames.filter((f) => f.op === "eph" && f.type === terminal);
const events = (sub: Subscriber) =>
  sub.durable(EventTypes.workSessionEvent).map((f) => WorkSessionEventPayload.parse(f.data).event);

beforeAll(async () => {
  stack = await startTestStack({ useListenerOrigin: true });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    email: "owner@terminal.test",
    password: "synthetic-fixture-only",
    orgName: "Output fixtures",
  });
  expect(setup.status).toBe(200);
  world = await workSessionCore(stack, owner, db);
  await world.device.close();
  device = await FakeDevice.openPaired(stack.baseUrl, world.token);
  device.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    controlTargets: 1,
    eventReceipts: 1,
    terminalOutput: 1,
    sessions: [],
    device: { name: "Signed peer", platform: "linux" },
    runtimes: [{ id: origin, installed: true, loggedIn: true, version: "2.1.336" }],
  });
  const welcome = await device.next((f) => f.type === "welcome");
  expect(welcome).toMatchObject({ eventReceipts: 1, controlTargets: 1, terminalOutput: 1 });
  device.send({ type: "resume", sessions: [] });
  await device.next((f) => f.type === "resume.ack");
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await device?.close();
  await world?.device.close();
  await db?.end();
  await stack?.stop();
});

async function begin() {
  const sessionId = await startSession(owner, device, world.projectId, { visibility: { kind: "project" } });
  const promptId = await submitPrompt(owner, sessionId);
  const cmd = await device.command("prompt", sessionId);
  const { attemptId } = PromptControlTarget.parse(cmd.payload.controlTarget);
  device.ack(cmd.id);
  device.event(sessionId, { type: "prompt.started", promptId });
  await deviceBarrier(device);
  const { lastSeq } = await sessionView(owner, sessionId);
  const command = { commandId: randomUUID(), attemptId, origin };
  const topic = `ws:${sessionId}`;
  const subscribe = (client: TestClient) => subscribeTopic(stack.baseUrl, client, topic, lastSeq);
  const chunk = (text: string, offset = 0) => ({
    type: "event",
    sessionId,
    event: { type: "command.output", ...command, stream: "stdout", offset, text, truncated: false },
  });
  return { sessionId, promptId, command, chunk, subscribe, topic };
}

async function terminalGrant() {
  const grant = await grantSessionActions(owner, world.host.userId, [G.TERMINAL_VIEW], world.unitId);
  return async () => {
    expect(
      (await owner.request("DELETE", `/api/v1/permission-rules/${grant.get(G.TERMINAL_VIEW)}`)).status,
    ).toBe(200);
  };
}

it("a reader keeps the timeline but loses live terminal output", async () => {
  const revoke = await terminalGrant();
  const { sessionId, command, chunk, subscribe, topic } = await begin();
  const live = await subscribe(owner);
  const peer = await subscribe(world.teammate.client);
  const marker = randomUUID();
  const first = chunk(`${marker} 🌎`);
  const second = chunk(randomUUID(), Buffer.byteLength(first.event.text));
  try {
    expect(live.outcome).toBe("subscribed");
    expect(peer.outcome).toBe("subscribed");
    expect(DeviceToServerFrame.safeParse(first).success).toBe(true);
    const { type: _type, ...body } = first.event;
    const frame = { op: "eph", topic, type: terminal, data: { sessionId, ...body } };
    expect(ClientFrame.safeParse(frame).success).toBe(false);
    for (const bad of [
      { ...first, localSeq: 1 },
      ...[
        { offset: -1 },
        { stream: "combined" },
        { origin: "codex" },
        { payload: true },
        { text: "🌎".repeat(2049) },
        { text: "/tmp/private" },
        { text: "\0" },
        { attemptId: undefined },
      ].map((patch) => ({ ...first, event: { ...first.event, ...patch } })),
    ])
      expect(DeviceToServerFrame.safeParse(bad).success).toBe(false);

    device.send(chunk("unbound"));
    device.event(sessionId, {
      type: "tool.started",
      toolUseId: command.commandId,
      name: "Bash",
      summary: marker,
    });
    device.event(sessionId, {
      type: "tool.completed",
      toolUseId: command.commandId,
      ok: true,
      summary: marker,
      output: marker,
    });
    device.event(sessionId, { type: "runtime.raw", rawType: "unknown", data: { text: marker } });
    device.send(chunk("not-a-command"));
    device.event(sessionId, { type: "command.started", ...command, summary: marker });
    await deviceBarrier(device);
    const cut = (await sessionView(owner, sessionId)).lastSeq;
    const cursor = device.seq;
    device.send({ ...first, event: { ...first.event, attemptId: randomUUID() } });
    device.send({ ...first, event: { ...first.event, commandId: randomUUID() } });
    device.send({ ...first, sessionId: randomUUID() });
    device.send(chunk("gap", 1));
    device.send(first);
    device.send(first);
    await deviceBarrier(device);
    await live.waitFor(() => output(live).length > 0);
    expect(output(live)).toEqual([frame]);
    expect((await sessionView(owner, sessionId)).lastSeq).toBe(cut);
    expect(device.frames.some((f) => f.type === "event.ack" && Number(f.localSeq) > cursor)).toBe(false);

    await revoke();
    device.send(second);
    device.event(sessionId, { type: "command.completed", ...command, exitCode: 0 });
    device.send(chunk("late", second.event.offset + Buffer.byteLength(second.event.text)));
    const final = { type: "assistant.message", messageId: randomUUID(), text: "Finished" };
    device.event(sessionId, final);
    await deviceBarrier(device);
    for (const sub of [live, peer]) {
      await sub.waitFor(() => events(sub).some((ev) => ev.type === "assistant.message"));
      expect(events(sub)).toContainEqual(final);
      expect(JSON.stringify(sub.durable())).not.toContain(marker);
      expect(sub.frames.some((f) => f.op === "revoked")).toBe(false);
    }
    expect(output(live)).toEqual([frame]);
    expect(output(peer)).toEqual([]);
    const replay = await subscribe(owner);
    try {
      expect(replay.outcome).toBe("subscribed");
      expect(output(replay)).toEqual([]);
      expect(events(replay)).toEqual(events(live));
      expect(events(replay)).toContainEqual({
        type: "command.started",
        ...command,
        summary: "Command started",
      });
      expect(events(replay)).toContainEqual({ type: "command.completed", ...command, exitCode: 0 });
    } finally {
      replay.close();
    }
    for (const client of [world.outsider.client, world.denied.client]) {
      const refused = await subscribe(client);
      expect(refused.outcome).toBe("error");
      expect(refused.durable()).toEqual([]);
      refused.close();
    }
    const detail = await sessionView(owner, sessionId);
    for (const value of [marker, second.event.text]) {
      expect(JSON.stringify(detail)).not.toContain(value);
      const result = await db.query(
        `
        select exists(select from app.stream_events e where strpos(e::text, $1)>0)
          or exists(select from app.audit_events a where strpos(a::text, $1)>0)
          or exists(select from app.notices n where strpos(n::text, $1)>0)
          or exists(select from pgboss.job j where strpos(j::text, $1)>0) as retained`,
        [value],
      );
      expect(result.rows).toEqual([{ retained: false }]);
    }
  } finally {
    live.close();
    peer.close();
  }
});

it("a held terminal frame is decided on its own connection after a permission change", async () => {
  const revoke = await terminalGrant();
  const { sessionId, command, chunk, subscribe, topic } = await begin();
  const reader = await subscribe(owner);
  const rt = stack.built.core.realtime;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const flush = Promise.withResolvers<void>();
  try {
    const check = rt.authorizeEphemeral.bind(rt);
    const sent = vi.spyOn(rt, "authorizeEphemeral").mockImplementationOnce(async (...args) => {
      const allowed = await check(...args);
      entered.resolve();
      await release.promise;
      return allowed;
    });
    device.event(sessionId, { type: "command.started", ...command, summary: "Command started" });
    device.send(chunk("first"));
    await entered.promise;
    const decide = rt.reauthorizeTopic.bind(rt);
    vi.spyOn(rt, "reauthorizeTopic").mockImplementation(async (auth, key) => {
      if (auth.userId === world.host.userId && key === topic) {
        held.resolve();
        await flush.promise;
      }
      return decide(auth, key);
    });
    await rt.invalidateSubscriptions({ organizationId: world.organizationId, topics: [topic] });
    await held.promise;
    device.send(chunk("second", 5));
    await deviceBarrier(device);
    await revoke();
    release.resolve();
    flush.resolve();
    const final = { type: "assistant.message", messageId: randomUUID(), text: "Still here" };
    device.event(sessionId, final);
    await reader.waitFor(() => events(reader).some((ev) => ev.type === "assistant.message"));
    await reader.waitFor(
      () =>
        sent.mock.settledResults.length >= 2 && sent.mock.settledResults.every((r) => r.type === "fulfilled"),
    );
    expect(output(reader)).toEqual([]);
    expect(events(reader)).toContainEqual(final);
  } finally {
    release.resolve();
    flush.resolve();
    reader.close();
  }
});

it("legacy tools remain private across replay truncation", async () => {
  const { sessionId, topic, promptId, command, subscribe } = await begin();
  const { core } = stack.built;
  const actor = { organizationId: world.organizationId, userId: world.host.userId };
  const marker = randomUUID();
  const at = new Date().toISOString();
  const final = { type: "assistant.message", messageId: randomUUID(), text: "Approved final" };
  const thought = { type: "assistant.thinking", promptId, text: "Human reasoning" };
  const complete = { type: "prompt.completed", promptId, usage: { inputTokens: 7, outputTokens: 9 } };
  const approval = {
    id: randomUUID(),
    workSessionId: sessionId,
    canDecide: true,
    request: { tool: marker, summary: marker, paths: [marker] },
    status: "pending",
    decidedBy: null,
    decidedByName: marker,
    decision: null,
    comment: marker,
    createdAt: at,
    decidedAt: null,
  };
  const before = await sessionView(owner, sessionId);
  const prompt = before.prompts.find((p) => p.id === promptId)!;
  expect(prompt).toBeDefined();
  const legacy = [
    ...[
      { type: "tool.started", toolUseId: marker, name: "Bash", summary: marker },
      { type: "tool.completed", toolUseId: marker, ok: true, summary: marker, output: marker },
      { type: "command.started", ...command, summary: marker },
      { type: "command.completed", ...command, exitCode: 0, output: marker },
      { type: "runtime.raw", rawType: marker, data: { text: marker } },
      { type: "approval.requested", approvalId: approval.id, tool: marker, summary: marker, paths: [marker] },
      { type: "command.output", ...command, stream: "stdout", offset: 0, text: marker, truncated: false },
      thought,
      final,
      complete,
    ].map((event) => ({ type: EventTypes.workSessionEvent, payload: { at, event } })),
    {
      type: EventTypes.promptUpdated,
      payload: { ...prompt, attachments: [{ name: marker }], clientKind: marker },
    },
    { type: EventTypes.approvalUpdated, payload: approval },
    { type: EventTypes.workSessionChanges, payload: { files: [{ path: marker }] } },
    { type: "old.unknown", payload: { data: marker } },
  ];
  // Write immutable pre-upgrade data without publishing it to live subscribers.
  const count = REPLAY_LIMIT + 1 + legacy.length;
  const { rows } = await db.query(
    `
   with head as (
     update app.streams set last_seq=last_seq+$3 where id=$1 and organization_id=$2
       returning last_seq-$3 as previous
   )
   insert into app.stream_events(stream_id,organization_id,seq,type,payload)
   select $1,$2,previous+n,coalesce(item->>'type','work_session.event'),
          coalesce(item->'payload',$5::jsonb)
   from head cross join generate_series(1,$3::int) n
   cross join lateral (select case when n>$6::int then $4::jsonb->(n-$6::int-1) end as item) input
   returning seq`,
    [
      topic,
      actor.organizationId,
      count,
      JSON.stringify(legacy),
      JSON.stringify({ at, event: { type: "session.settings", effort: "low" } }),
      REPLAY_LIMIT + 1,
    ],
  );
  expect(rows).toHaveLength(count);
  const head = Math.max(...rows.map((r) => Number(r.seq)));
  const after = head - legacy.length;
  for (const client of [owner, world.teammate.client]) {
    const gap = await subscribe(client);
    const replay = await subscribeTopic(stack.baseUrl, client, topic, after);
    try {
      expect(gap.frames).toContainEqual({ op: "resync", topic });
      expect(gap.durable()).toEqual([]);
      expect(replay.outcome).toBe("subscribed");
      expect(replay.durable().map((f) => f.seq)).toEqual(legacy.map((_, i) => after + i + 1));
      expect(JSON.stringify(replay.frames)).not.toContain(marker);
      expect(output(replay)).toEqual([]);
      const view = await sessionView(client, sessionId);
      expect(view.lastSeq).toBe(head);
      expect(JSON.stringify(view)).not.toContain(marker);
      const replayed = replay.durable(EventTypes.workSessionEvent).flatMap((f) => {
        const parsed = WorkSessionEventPayload.safeParse(f.data);
        return parsed.success ? [parsed.data.event] : [];
      });
      expect(replayed).toEqual(view.events.filter((e) => e.seq > after).map((e) => e.event));
      expect(replayed).toEqual(expect.arrayContaining([thought, final, complete]));
      expect(replayed.some((e) => e.type === "command.output")).toBe(false);
      expect(replay.durable(EventTypes.approvalUpdated)[0]?.data).toMatchObject({
        comment: null,
        canDecide: false,
      });
      expect(replay.durable(EventTypes.workSessionChanges)[0]?.data).toEqual({ invalidated: true });
      expect(replay.durable(EventTypes.promptUpdated)[0]?.data).toMatchObject({
        id: promptId,
        body: prompt.body,
      });
    } finally {
      gap.close();
      replay.close();
    }
  }
  await core.db.withTenant(actor, async (tx) => {
    const [session] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId));
    const bot = await readBotWorkSession(
      tx,
      { core, perms: createPermissionService(core) },
      { session: session!, sponsorUserId: actor.userId, agentId: randomUUID() },
    );
    const page = await readSessionForPerson(tx, core, { sessionId, viewerId: actor.userId });
    expect(bot.cursor).toBe(head);
    expect(bot.tools).toContainEqual({ name: "Bash", ok: true, summary: "Tool started" });
    for (const body of [bot, page]) {
      expect(JSON.stringify(body)).not.toContain(marker);
      expect(JSON.stringify(body)).not.toContain(thought.text);
      expect(JSON.stringify(body)).toContain(final.text);
    }
  });
  const stored = await db.query(
    "select count(*)::int n from app.stream_events where stream_id=$1 and seq>$2 and strpos(payload::text,$3)>0",
    [topic, after, marker],
  );
  expect(stored.rows[0].n).toBe(legacy.length - 3);
});

it("rechecks a historical reader after a paused snapshot and on every cursor", async () => {
  const { sessionId, topic } = await begin();
  const { client, userId } = world.teammate;
  const rt = stack.built.core.realtime;
  const actor = { organizationId: world.organizationId, userId };
  const before = await sessionView(client, sessionId);
  device.event(sessionId, { type: "assistant.message", messageId: randomUUID(), text: "Restricted answer" });
  await deviceBarrier(device);
  const allowed = await rt.replay(actor, topic, before.lastSeq);
  expect(JSON.stringify(allowed)).toContain("Restricted answer");
  const last = rt.lastSeq.bind(rt);
  let rule: string | undefined;
  vi.spyOn(rt, "lastSeq").mockImplementation(async (tx, key) => {
    const cut = await last(tx, key);
    if (key === topic && !rule) {
      const denied = await owner.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: userId,
        permission: "work_session.read",
        effect: "deny",
      });
      expect(denied.status).toBe(200);
      rule = denied.body?.id as string;
    }
    return cut;
  });
  try {
    const response = await client.request("GET", `/api/v1/work-sessions/${sessionId}`);
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain("Restricted answer");
    await expect(rt.replay(actor, topic, before.lastSeq)).rejects.toThrow();
    await expect(rt.replay({ ...actor, organizationId: randomUUID() }, topic, 0)).rejects.toThrow();
    await expect(rt.replay({ ...actor, userId: null }, topic, 0)).rejects.toThrow();
  } finally {
    if (rule) expect((await owner.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
  }
});
