import { randomUUID } from "node:crypto";
import {
  AgentChannelContextReadResponse,
  type AgentMentionEvent,
  CONTEXT_READ_MAX_BYTES,
  CONTEXT_READ_TOOL_NAME,
  type ContextRef,
  MessagePage,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { codeOf, ok, type Res } from "../../testing-sandbox";

let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
async function channel(name: string) {
  const c = await ok(
    s.victor.request("POST", "/api/v1/channels", { name, visibility: "private" }) as Promise<Res>,
  );
  await ok(
    s.victor.request("POST", `/api/v1/channels/${c.id}/members`, {
      kind: "user",
      id: s.samId,
    }) as Promise<Res>,
  );
  return String(c.id);
}
async function about(...contextRefs: ContextRef[]) {
  const chat = await ok(
    s.sam.request("POST", s.chats, { body: "Please summarize", contextRefs }) as Promise<Res>,
  );
  return s.mention(chat.message.id);
}
async function read(event: AgentMentionEvent, ref = 1, before?: number) {
  return AgentChannelContextReadResponse.parse(
    await ok(s.cell("/context/read", { eventId: event.eventId, agentId: event.agent.id, ref, before })),
  );
}
async function snapshot(event: AgentMentionEvent) {
  const page = MessagePage.parse(
    await ok(s.sam.request("GET", `${s.path(event.conversation.id)}/messages`) as Promise<Res>),
  );
  return page.messages.find((m) => m.id === event.message.id);
}
it("keeps references structural, discloses text only to a claimed tool, and checks access again", async () => {
  const id = await channel("updates");
  const root = await s.post(id, "canary-ctx-1 at /private/ocw-0733-example/draft");
  await s.post(id, "canary-ctx-2", { threadRootId: root.id });
  const event = await about(
    { kind: "channel", conversationId: id },
    { kind: "thread", conversationId: id, rootMessageId: root.id },
  );
  expect(event.aboutContext).toEqual([
    { ordinal: 1, kind: "channel", label: "#updates" },
    { ordinal: 2, kind: "thread", label: "Thread in #updates" },
  ]);
  expect(event.turn?.tools).toContain(CONTEXT_READ_TOOL_NAME);
  expect(JSON.stringify(event)).not.toContain("canary-ctx");
  expect((await snapshot(event))?.contextRefs?.[1]).toMatchObject({
    href: `/chat/${id}?thread=${root.id}`,
    readable: true,
  });
  expect((await s.cell("/context/read", { eventId: event.eventId, agentId: s.scoutId, ref: 1 })).status).toBe(
    404,
  );
  expect(
    (await s.otherCell("/context/read", { eventId: event.eventId, agentId: s.botId, ref: 1 })).status,
  ).toBe(404);
  for (const client of [s.alex, s.victor, s.eve]) {
    const hidden = await client.request("GET", `${s.path(event.conversation.id)}/messages`);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.body)).not.toContain("#updates");
  }
  const answer = await read(event);
  expect(answer).toMatchObject({
    ok: true,
    kind: "channel",
    items: 1,
    untrusted: true,
    text: expect.stringContaining("canary-ctx-1"),
  });
  if (answer.ok) {
    expect(answer.text).not.toContain("canary-ctx-2");
    expect(answer.text).not.toContain("ocw-0733-example");
    expect(answer.text).toContain("at <path>");
  }
  const thread = await read(event, 2);
  expect(thread).toMatchObject({
    ok: true,
    items: 2,
    text: expect.stringMatching(/canary-ctx-1[\s\S]+canary-ctx-2/),
  });
  expect(await read(event, 3)).toMatchObject({ ok: false, code: "context_ref_unknown" });
  const rows = await s.su.query("select tainted,context_reads from app.agent_turns where event_id=$1", [
    event.eventId,
  ]);
  expect(rows.rows[0]).toEqual({ tainted: true, context_reads: 2 });
  const audits = await s.su.query(
    "select metadata from app.audit_events where action='agent.context.read' and metadata->>'turnEventId'=$1",
    [event.eventId],
  );
  expect(audits.rows).toHaveLength(2);
  expect(JSON.stringify(audits.rows)).not.toMatch(/canary-ctx|updates/);
  const pings = await s.su.query(
    "select payload from app.stream_events where stream_id=any($1::text[]) and payload::text like $2",
    [[`conv:${event.conversation.id}`, `user:${s.samId}`], `%${event.message.id}%`],
  );
  expect(JSON.stringify(pings.rows)).not.toMatch(/contextRefs|#updates/);
  await ok(s.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${s.samId}`) as Promise<Res>);
  expect(await read(event)).toMatchObject({ ok: false, code: "context_unreadable" });
  expect((await snapshot(event))?.contextRefs?.[0]).toMatchObject({
    label: null,
    readable: false,
    href: null,
  });
  expect((await s.cell("/context/read", { eventId: event.eventId, agentId: s.scoutId, ref: 1 })).status).toBe(
    404,
  );
  await s.done(event);
  expect((await s.cell("/context/read", { eventId: event.eventId, agentId: s.botId, ref: 1 })).status).toBe(
    404,
  );
});
it("never attaches to a shared destination or resolves a guessed id or mismatched root", async () => {
  const id = await channel("agenda");
  const ref = { kind: "channel", conversationId: id };
  const dm = await ok(
    s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "user", id: s.alexId }] }) as Promise<Res>,
  );
  const send = (dest: string, contextRefs: unknown[]) =>
    s.sam.request("POST", `${s.path(dest)}/messages`, { body: "explain", contextRefs }) as Promise<Res>;
  for (const dest of [id, s.samDm, dm.id]) {
    const res = await send(dest, [ref]);
    expect(res.status).toBe(400);
    expect(codeOf(res)).toBe("context_refs_not_allowed");
  }
  const otherRoot = await s.post(dm.id, "wrong source");
  const foreign = await ok(
    s.eve.request("POST", "/api/v1/channels", {
      name: "foreign-agenda",
      visibility: "public",
    }) as Promise<Res>,
  );
  const privateElsewhere = await ok(
    s.victor.request("POST", "/api/v1/channels", {
      name: "private-elsewhere",
      visibility: "private",
    }) as Promise<Res>,
  );
  for (const target of [
    { ...ref, conversationId: randomUUID() },
    { ...ref, conversationId: foreign.id },
    { ...ref, conversationId: privateElsewhere.id },
    { ...ref, kind: "thread", rootMessageId: otherRoot.id },
    { kind: "work_session", sessionId: randomUUID() },
  ]) {
    const res = await send(s.personalDm, [target]);
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe("context_unreadable");
  }
  expect((await send(s.personalDm, [ref, ref, ref, ref])).status).toBe(400);
  const { id: chat, event } = await s.open();
  expect(event.turn?.tools).not.toContain(CONTEXT_READ_TOOL_NAME);
  const queued = await s.post(chat, "later", { contextRefs: [{ kind: "channel", conversationId: dm.id }] });
  expect((await s.queue(chat)).items[0]?.hasContext).toBe(true);
  await s.done(event);
  expect((await s.mention(queued.id)).aboutContext?.[0]?.label).toMatch(/Chat with Alex/);
});
it("bounds UTF-8 output, pages backwards and serializes the tenth successful read", async () => {
  const id = await channel("reports");
  for (let i = 0; i < 4; i++) await s.post(id, `row-${i} ${"界".repeat(5000)}`);
  const event = await about({ kind: "channel", conversationId: id });
  const recent = await read(event);
  expect(recent.ok).toBe(true);
  if (!recent.ok) return;
  expect(recent.items).toBe(2);
  expect(Buffer.byteLength(recent.text)).toBe(recent.bytes);
  expect(recent.bytes).toBeLessThanOrEqual(CONTEXT_READ_MAX_BYTES);
  const older = await read(event, 1, recent.nextBefore ?? 0);
  expect(older).toMatchObject({
    ok: true,
    items: 2,
    nextBefore: null,
    text: expect.stringContaining("row-0"),
  });
  for (let i = 0; i < 7; i++) expect((await read(event)).ok).toBe(true);
  const last = await Promise.all([read(event), read(event)]);
  expect(last.filter((r) => r.ok)).toHaveLength(1);
  expect(last.find((r) => !r.ok)).toMatchObject({ code: "context_read_limit" });
});
it("reads private session output as its viewer, bounded and redacted across pages", async () => {
  async function session(org: string, user: string) {
    const device = randomUUID(),
      project = randomUUID(),
      conversation = randomUUID(),
      id = randomUUID();
    await s.su.query(
      "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash,status,runtime_info) values ($1,$2,$3,'Device','darwin',$4,'online','[]')",
      [device, org, user, randomUUID()],
    );
    await s.su.query(
      "insert into app.projects(id,organization_id,device_id,local_id,name) values ($1,$2,$3,'repo','Atlas')",
      [project, org, device],
    );
    await s.su.query(
      "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,'work_session','Build')",
      [conversation, org],
    );
    await s.su.query(
      "insert into app.work_sessions(id,organization_id,conversation_id,device_id,project_id,title,created_by,status) values($1,$2,$3,$4,$5,'Atlas build',$6,'idle')",
      [id, org, conversation, device, project, user],
    );
    return id;
  }
  const sessionId = await session(s.orgA, s.samId);
  const topic = `ws:${sessionId}`;
  await s.su.query("insert into app.streams(id,organization_id,last_seq) values ($1,$2,40)", [topic, s.orgA]);
  await s.su.query(
    `insert into app.stream_events(stream_id,seq,organization_id,type,payload)
 select $1,i,$2,'work_session.event',jsonb_build_object('at',$3::text,'event',jsonb_build_object('type','assistant.message','messageId',i::text,'text','canary-ctx-3 at /private/ocw-0733-example/work '||i::text)) from generate_series(1,40)i`,
    [topic, s.orgA, new Date().toISOString()],
  );
  const event = await about({ kind: "work_session", sessionId });
  expect(event.aboutContext?.[0]?.label).toBe("Atlas build");
  expect(JSON.stringify(event)).not.toContain("canary-ctx-3");
  const latest = await read(event);
  expect(latest).toMatchObject({ ok: true, items: 30, text: expect.stringContaining("canary-ctx-3") });
  if (!latest.ok) return;
  expect(latest.text).not.toContain("ocw-0733-example");
  expect(latest.text).toContain("at <path>");
  expect(await read(event, 1, latest.nextBefore ?? 0)).toMatchObject({
    ok: true,
    items: 10,
    nextBefore: null,
  });
  for (const foreign of [await session(s.orgA, s.alexId), await session(s.orgB, s.eveId)]) {
    const res = await s.sam.request("POST", s.chats, {
      body: "explain",
      contextRefs: [{ kind: "work_session", sessionId: foreign }],
    });
    expect(res.status).toBe(403);
  }
});
