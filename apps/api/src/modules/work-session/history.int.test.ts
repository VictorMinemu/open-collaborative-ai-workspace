import { randomUUID } from "node:crypto";
import { EventTypes, WorkHistoryPage, WorkPrompt, WorkTranscriptPage } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { deviceBarrier, sessionView, workSessionCore } from "../../testing-work-session-core";
import { invite, setAudience, startSession } from "../../testing-workzone";

let stack: TestStack;
let db: pg.Client;
let owner: TestClient;
let world: Awaited<ReturnType<typeof workSessionCore>>;
const logProbe = "unloggedhistoryprobe";
let logged = false;
let requests = 0;
const base = "/api/v1/work-sessions";
beforeAll(async () => {
  stack = await startTestStack({
    env: { LOG_LEVEL: "info" },
    logStream: {
      write(line) {
        if (line.includes("/work-sessions/history")) requests++;
        if (line.includes(logProbe)) logged = true;
      },
    },
  });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Host",
    email: "host@history.example.test",
    password: randomUUID(),
    orgName: "History fixtures",
  });
  expect(setup.status).toBe(200);
  world = await workSessionCore(stack, owner, db);
}, 180_000);
afterAll(async () => {
  await world?.device.close();
  await db?.end();
  await stack?.stop();
});

const start = (title: string) =>
  startSession(owner, world.device, world.projectId, { title, visibility: { kind: "project" } });
const history = (client: TestClient, q: string, extra = "") =>
  client.request("GET", `${base}/history?q=${encodeURIComponent(q)}${extra}`);
async function find(client: TestClient, q: string, extra = "") {
  const result = await history(client, q, extra);
  expect(result.status).toBe(200);
  return WorkHistoryPage.parse(result.body);
}
async function send(id: string, body: string) {
  const response = await owner.request("POST", `${base}/${id}/prompts`, { body });
  expect(response.status).toBe(200);
  return WorkPrompt.parse(response.body).id;
}
async function running(id: string, body: string) {
  const promptId = await send(id, body);
  const command = await world.device.command("prompt", id);
  world.device.ack(command.id);
  world.device.event(id, { type: "prompt.started", promptId });
  await deviceBarrier(world.device);
  return promptId;
}
async function change(id: string, pid: string, body?: string) {
  const { session, prompts } = await sessionView(owner, id);
  const result = await owner.request(body ? "PATCH" : "DELETE", `${base}/${id}/prompts/${pid}`, {
    operationId: randomUUID(),
    expectedQueueRevision: session.queueRevision,
    expectedVersion: prompts.find((p) => p.id === pid)!.version,
    body,
  });
  expect(result.status).toBe(200);
}

it("only current authorized titles, prompts and final answers match", async () => {
  const reader = world.teammate.client;
  const old = await start("withdrawn title");
  expect((await owner.request("PATCH", `${base}/${old}`, { title: "orbitmark archive" })).status).toBe(200);
  expect((await owner.request("POST", `${base}/${old}/archive`)).status).toBe(200);
  const id = await start("Orbitmark current");
  const promptId = await running(id, "orbitmark running");
  const edited = await send(id, "withdrawn edit");
  await change(id, edited, "orbitmark edited");
  const cancelled = await send(id, "withdrawn cancellation");
  await change(id, cancelled);
  world.device.event(id, {
    type: "assistant.message",
    messageId: "a",
    text: `${"x".repeat(300)}orbitmark final`,
  });
  world.device.event(id, { type: "assistant.thinking", promptId, text: "withdrawn thought" });
  await deviceBarrier(world.device);
  const hits = await find(reader, "orbitmark");
  expect(hits.items).toHaveLength(5);
  expect(hits.nextCursor).toBeNull();
  expect(hits.items.filter((r) => r.sessionId === old)).toHaveLength(1);
  expect(hits.items.filter((r) => r.sessionId === id)).toHaveLength(4);
  for (const hit of hits.items) {
    expect(Object.keys(hit).sort()).toEqual(["cursor", "sessionId", "snippet"]);
    expect(hit.snippet.toLowerCase()).toContain("orbitmark");
    expect(hit.snippet.length).toBeLessThanOrEqual(240);
  }
  expect((await find(reader, "withdrawn")).items).toEqual([]);
  for (const client of [world.denied.client, world.outsider.client])
    expect(await find(client, "orbitmark")).toEqual({ items: [], nextCursor: null });
  const global = await reader.request("GET", "/api/v1/search?q=orbitmark");
  expect(global.status).toBe(200);
  expect(JSON.stringify(global.body).toLowerCase().includes("orbitmark")).toBe(false);
});

it("binds opaque keyset pages to the principal and query and holds the same cutoff", async () => {
  const id = await start("pageprobe");
  await running(id, "pageprobe first");
  await send(id, "pageprobe second");
  const page = await find(owner, "pageprobe", "&limit=1");
  expect(page.items).toHaveLength(1);
  expect(page.nextCursor).toBeTruthy();
  const extra = `&limit=2&cursor=${page.nextCursor}`;
  await send(id, "pageprobe late");
  const rest = await find(owner, "pageprobe", extra);
  expect(rest.nextCursor).toBeNull();
  expect(new Set([...page.items, ...rest.items].map((hit) => hit.snippet))).toEqual(
    new Set(["pageprobe", "pageprobe first", "pageprobe second"]),
  );
  for (const client of [world.teammate.client, world.outsider.client])
    expect((await history(client, "pageprobe", extra)).status).toBe(400);
  expect((await history(owner, "other", extra)).status).toBe(400);
  expect((await history(owner, "pageprobe", `${extra}x`)).status).toBe(400);
  expect((await history(owner, "pageprobe", `&cursor=${page.items[0]!.cursor}`)).status).toBe(400);
});

it("rejects ambiguous or unbounded requests without recording search text", async () => {
  expect((await history(owner, logProbe)).status).toBe(200);
  for (const q of [" ", "\0", "w".repeat(161)]) expect((await history(owner, q)).status).toBe(400);
  for (const extra of [
    "&q=again",
    "&limit=51",
    "&limit=0",
    "&limit=2.2",
    "&limit=01",
    "&scope=all",
    "&cursor=not.valid",
  ]) {
    const bad = await history(owner, logProbe, extra);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body).includes(logProbe)).toBe(false);
  }
  expect(requests).toBeGreaterThan(0);
  expect(logged).toBe(false);
});

const transcript = (client: TestClient, id: string, query = "") =>
  client.request("GET", `${base}/${id}/transcript${query}`);
async function page(client: TestClient, id: string, query = "") {
  const res = await transcript(client, id, query);
  expect(res.status).toBe(200);
  const result = WorkTranscriptPage.parse(res.body);
  expect(result.sessionId).toBe(id);
  return result;
}

it("a result beyond EVENT_WINDOW opens at its exact cursor", async () => {
  const id = await start("Earlier events");
  const reader = world.teammate.client;
  const attemptId = randomUUID();
  const messageId = "same";
  const at = new Date().toISOString();
  const topic = `ws:${id}`;
  const { core } = stack.built;
  const match = await core.db.withTenant(
    { organizationId: world.organizationId, userId: world.host.userId },
    async (tx) => {
      const add = (event: object) =>
        core.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, { at, event });
      await add({
        type: "approval.requested",
        approvalId: randomUUID(),
        summary: "maskprobe",
        tool: "maskprobe",
        paths: ["maskprobe"],
      });
      await add({
        type: "tool.completed",
        toolUseId: "one",
        ok: true,
        output: "maskprobe",
        summary: "maskprobe",
      });
      await add({ type: "file.changed", path: "maskprobe.txt", change: "added" });
      await add({ type: "assistant.checkpoint", attemptId, messageId, start: 0, end: 9, text: "maskprobe" });
      await add({ type: "assistant.message", attemptId, messageId, text: "maskprobe" });
      await add({ type: "assistant.message", attemptId, messageId, text: "attemptprobe first" });
      await core.realtime.appendEvent(tx, topic, EventTypes.sessionComment, {
        type: EventTypes.sessionComment,
        sessionId: id,
        operationId: randomUUID(),
        commentId: randomUUID(),
        userId: world.host.userId,
        mentionUserIds: [],
        at,
        text: "Reader note",
      });
      const seq = await add({
        type: "assistant.message",
        attemptId: randomUUID(),
        messageId,
        text: "attemptprobe second",
      });
      // Seed the time-tied filler in one tenant transaction. No live observer needs these frames.
      const filler = { at, event: { type: "session.settings", effort: "low" } };
      await tx.execute(sql`
        with head as (
          update app.streams set last_seq=last_seq+1501
          where id=${topic} and organization_id=${world.organizationId}
          returning last_seq, organization_id, id
        )
        insert into app.stream_events (stream_id, seq, organization_id, type, payload, actor_user_id)
        select id, n, organization_id, ${EventTypes.workSessionEvent}, ${JSON.stringify(filler)}::jsonb, ${world.host.userId}
        from head cross join lateral generate_series(last_seq-1500, last_seq) n`);
      return seq;
    },
  );
  const detail = await sessionView(reader, id);
  expect(detail.events[0]!.seq).toBeGreaterThan(match);
  expect((await find(reader, "maskprobe")).items).toHaveLength(0);
  const results = await find(reader, "attemptprobe");
  expect(results.items).toHaveLength(2);
  const hit = results.items.find((item) => item.snippet.endsWith("second"))!;
  const anchor = await page(reader, id, `?limit=2&before=${hit.cursor}`);
  expect(anchor.matchSeq).toBe(match);
  expect(anchor.items.map((e) => e.seq)).toEqual([match - 1, match]);
  expect(anchor.items[0]).toMatchObject({ kind: "comment", text: "Reader note" });
  expect(anchor.items[0]).not.toHaveProperty("operationId");
  expect(anchor.items[1]).toMatchObject({
    kind: "event",
    event: { type: "assistant.message", text: "attemptprobe second" },
  });
  expect(anchor.before).toBeTruthy();
  expect(anchor.after).toBeTruthy();
  const preceding = await page(reader, id, `?before=${anchor.before}`);
  expect(preceding.items.at(-1)!.seq).toBe(match - 2);
  expect(preceding.before).toBeNull();
  expect(
    preceding.items.filter((row) => row.kind === "event" && row.event.type === "assistant.message"),
  ).toHaveLength(1);
  expect(
    preceding.items.filter((row) => row.kind === "event" && row.event.type === "assistant.checkpoint"),
  ).toHaveLength(0);
  const approval = preceding.items.find(
    (row) => row.kind === "event" && row.event.type === "approval.requested",
  );
  expect(approval).toMatchObject({ event: { tool: "a tool", paths: [] } });
  expect(
    JSON.stringify(
      preceding.items.filter((item) => item.kind !== "event" || item.event.type !== "file.changed"),
    ).includes("maskprobe"),
  ).toBe(false);
  await core.db.withTenant(
    { organizationId: world.organizationId, userId: world.host.userId },
    async (tx) => {
      await core.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, {
        at,
        event: { type: "session.settings", effort: "high" },
      });
    },
  );
  const next = await page(reader, id, `?after=${anchor.after}&limit=4`);
  expect(next.lastSeq).toBe(anchor.lastSeq);
  expect(next.items.map((e) => e.seq)).toEqual([match + 1, match + 2, match + 3, match + 4]);
  const back = await page(reader, id, `?limit=2&before=${next.before}`);
  expect(back.items).toEqual(anchor.items);
  const head = await page(reader, id, "?limit=1");
  expect(head.items[0]!.seq).toBe(anchor.lastSeq + 1);
  expect(head.after).toBeNull();
}, 45_000);

it("refuses invalid, cross-session, cross-tenant and stale transcript positions", async () => {
  const reader = world.requester.client;
  const id = await start("Transcript scope");
  const other = await start("Other session");
  await running(id, "First");
  const pid = await send(id, "needleprobe");
  const hit = (await find(reader, "needleprobe")).items[0]!;
  const query = `?before=${hit.cursor}`;
  const initial = await page(reader, id, query);
  expect(initial.items.at(-1)).toMatchObject({ kind: "prompt", id: pid, body: "needleprobe" });
  for (const client of [world.denied.client, world.outsider.client])
    expect((await transcript(client, id)).status).toBe(404);
  expect((await transcript(owner, id, query)).status).toBe(400);
  expect((await transcript(reader, other, query)).status).toBe(400);
  for (const bad of [
    `${query}&after=${hit.cursor}`,
    `${query}&unknown=1`,
    "?before=bad",
    "?limit=51",
    `${query}x`,
    `?after=${hit.cursor}`,
  ])
    expect((await transcript(reader, id, bad)).status).toBe(400);
  await change(id, pid, "updatedprobe");
  expect((await transcript(reader, id, query)).status).toBe(400);
  const updated = (await find(reader, "updatedprobe")).items[0]!;
  const fresh = await page(reader, id, `?before=${updated.cursor}`);
  expect(fresh.items.filter((r) => r.kind === "prompt" && r.id === pid)).toHaveLength(1);
  expect(JSON.stringify(fresh).includes("needleprobe")).toBe(false);
  await change(id, pid);
  expect((await transcript(reader, id, `?before=${updated.cursor}`)).status).toBe(400);
  expect(JSON.stringify(await page(reader, id)).includes("updatedprobe")).toBe(false);
  await setAudience(owner, id, { kind: "owner" });
  expect((await transcript(reader, id, query)).status).toBe(404);
});

it("drops changed hits or revoked pages after selection and before response", async () => {
  const id = await start("Late change");
  const reader = world.teammate.client;
  await running(id, "Active");
  const pid = await send(id, "delayedprobe");
  const { realtime } = stack.built.core;
  const original = realtime.isSessionRevoked.bind(realtime);
  const during = async <T>(change: () => Promise<unknown>, operation: () => Promise<T>) => {
    let invoked = false;
    const check = vi.spyOn(realtime, "isSessionRevoked").mockImplementation(async (sid) => {
      if (!invoked) {
        invoked = true;
        await change();
      }
      return original(sid);
    });
    try {
      const answer = await operation();
      expect(invoked).toBe(true);
      return answer;
    } finally {
      check.mockRestore();
    }
  };
  expect(
    (
      await during(
        () => change(id, pid, "differentprobe"),
        () => find(reader, "delayedprobe"),
      )
    ).items,
  ).toEqual([]);
  const current = (await find(reader, "differentprobe")).items[0]!;
  const denied = await during(
    () => setAudience(owner, id, { kind: "owner" }),
    () => transcript(reader, id, `?before=${current.cursor}`),
  );
  expect(denied.status).toBe(404);
  expect(JSON.stringify(denied.body).includes("differentprobe")).toBe(false);
  expect((await find(reader, "differentprobe")).items).toEqual([]);
});

it("audits administrator-only search and transcript reads once per session without text", async () => {
  const id = await start("auditedprobe");
  await running(id, "auditedprobe");
  const admin = await invite(stack, owner, `${randomUUID()}@history.test`, "Review", "admin");
  const hits = await find(admin.client, "auditedprobe");
  expect(hits.items).toHaveLength(2);
  await page(admin.client, id, `?before=${hits.items[0]!.cursor}`);
  const audit = await db.query(
    "select * from app.audit_events where action='work_session.viewed_as_admin' and session_id=$1 and actor_id=$2",
    [id, admin.userId],
  );
  expect(audit.rows).toHaveLength(2);
  expect(
    audit.rows.every(
      (row) =>
        row.organization_id === world.organizationId &&
        row.device_id === world.deviceId &&
        row.resource_id === id,
    ),
  ).toBe(true);
  expect(JSON.stringify(audit.rows).includes("auditedprobe")).toBe(false);
});

it("skips invalid envelopes in searches and continues past them in transcript pages", async () => {
  const id = await start("Validated records");
  const { core } = stack.built;
  const actor = { organizationId: world.organizationId, userId: world.host.userId };
  const at = new Date().toISOString();
  const topic = `ws:${id}`;
  const first = await core.db.withTenant(actor, async (tx) => {
    const add = (event: object) =>
      core.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, { at, event });
    const seq = await add({ type: "assistant.message", messageId: "first", text: "validrecord" });
    await add({ type: "assistant.message", text: "invalidrecord" });
    await add({ type: "assistant.message", messageId: "bad", text: "invalidrecord", extra: true });
    await add({ type: "assistant.message", messageId: "last", text: "lastrecord" });
    return seq;
  });
  const reader = world.teammate.client;
  expect((await find(reader, "invalidrecord", "&limit=1")).items).toHaveLength(0);
  const hit = (await find(reader, "lastrecord")).items[0]!;
  const anchor = await page(reader, id, `?before=${hit.cursor}&limit=2`);
  expect(anchor.items.map((row) => row.seq)).toEqual([first, first + 3]);
  const head = await page(reader, id, "?limit=1");
  const preceding = await page(reader, id, `?before=${head.before}&limit=1`);
  expect(preceding.items.map((row) => row.seq)).toEqual([first]);
});
