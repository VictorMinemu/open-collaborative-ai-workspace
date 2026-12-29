import { randomUUID } from "node:crypto";
import { CoordinationCase, CoordinationInbox } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
const route = "/api/v1/coordination";
it("keeps a bilateral inbox, separates delivery from acceptance and verifies only the reviewed version", async () => {
  const { s } = f.get();
  const payload = {
    requestId: randomUUID(),
    kind: "request",
    recipientId: s.samId,
    subject: "Check the delivery",
    dueAt: null,
  };
  const post = (body: unknown) => s.victor.request("POST", route, body) as Promise<Res>;
  expect((await post({ ...payload, senderId: s.alexId })).status).toBe(400);
  expect((await post({ ...payload, recipientId: s.eveId })).status).toBe(404);
  const create = async () => CoordinationCase.parse(await ok(post(payload), 201));
  const [one, two] = await Promise.all([create(), create()]);
  expect(one).toEqual(two);
  expect(one).toMatchObject({ senderId: s.victorId, state: "requested" });
  expect((await post({ ...payload, subject: "Other" })).status).toBe(409);
  const list = async (who: typeof s.sam) =>
    CoordinationInbox.parse(await ok(who.request("GET", route) as Promise<Res>)).cases;
  expect(await list(s.sam)).toContainEqual(one);
  expect(await list(s.alex)).not.toContainEqual(one);
  expect(await list(s.eve)).not.toContainEqual(one);
  const decide = (who: typeof s.sam, action: string, version: number, note = "", id = one.id) =>
    who.request("POST", `${route}/${id}`, { action, version, note }) as Promise<Res>;
  expect((await decide(s.alex, "accept", 1)).status).toBe(404);
  expect((await decide(s.victor, "accept", 1)).status).toBe(409);
  await ok(decide(s.sam, "counter", 1, "Can deliver by Friday"));
  expect((await decide(s.victor, "approve", 1)).status).toBe(409);
  await ok(decide(s.victor, "approve", 2));
  expect((await decide(s.sam, "submit", 3)).status).toBe(400);
  await ok(decide(s.sam, "submit", 3, "Confirmation no. 37"));
  expect((await decide(s.sam, "verify", 4)).status).toBe(409);
  const final = CoordinationCase.parse(await ok(decide(s.victor, "verify", 4)));
  expect(final.state).toBe("verified");
  expect(final.events.map((e) => e.actorId)).toEqual([s.samId, s.victorId, s.samId, s.victorId]);
  expect((await decide(s.victor, "verify", 4)).status).toBe(409);
  const notice = CoordinationCase.parse(
    await ok(post({ ...payload, kind: "notice", requestId: randomUUID() }), 201),
  );
  expect((await decide(s.sam, "accept", 1, "", notice.id)).status).toBe(409);
  await ok(decide(s.sam, "acknowledge", 1, "", notice.id));
});

it("allows only a participant to prepare the exact revision in an isolated private agent turn", async () => {
  const { s, personal } = f.get();
  const create = async (recipientId: string) =>
    CoordinationCase.parse(
      await ok(
        s.victor.request("POST", route, {
          requestId: randomUUID(),
          recipientId,
          kind: "request",
          subject: "Untrusted delivery details",
          dueAt: null,
        }) as Promise<Res>,
        201,
      ),
    );
  const mine = await create(s.samId);
  const other = await create(s.alexId);
  const prepare = (id: string, version = 1) =>
    s.sam.request("POST", `/api/v1/agents/${personal}/chats`, {
      body: "Prepare a private brief with options and a draft reply. Do not take action.",
      caseRef: { id, version },
      clientMessageId: randomUUID(),
    }) as Promise<Res>;
  expect((await prepare(other.id)).status).toBe(404);
  expect((await prepare(mine.id, 2)).status).toBe(409);
  const [chat, retry] = await Promise.all([ok(prepare(mine.id)), ok(prepare(mine.id))]);
  expect(retry.chat.id).toBe(chat.chat.id);
  expect(retry.message.id).toBe(chat.message.id);
  const privateChat = `/api/v1/agent-chats/${chat.chat.id}`;
  expect((await s.sam.request("GET", privateChat)).status).toBe(200);
  expect((await s.victor.request("GET", privateChat)).status).toBe(404);
  const rows = await s.su.query(
    "select payload from app.stream_events where type='agent.mention.v1' and payload->'message'->>'id'=$1",
    [chat.message.id],
  );
  const event = rows.rows[0]?.payload;
  expect(event?.caseBrief).toMatchObject({
    subject: mine.subject,
    state: "requested",
    direction: "incoming",
  });
  expect(event.message.text).not.toContain(mine.subject);
  expect(event.turn).toMatchObject({ tainted: true, tools: [], toolFlags: {}, memory: [] });
  expect(
    (await s.su.query("select tools,tainted from app.agent_turns where message_id=$1", [chat.message.id]))
      .rows,
  ).toEqual([{ tools: [], tainted: true }]);
  expect(
    (await s.su.query("select state from app.coordination_cases where id=$1", [mine.id])).rows[0].state,
  ).toBe("requested");

  // ADR-0156: a brief whose turn was lost is asked again as the same brief, without tools, while it is still current.
  const lose = (eventId: string) =>
    s.su.query("update app.agent_turns set lost_at=now() where event_id=$1", [eventId]);
  const again = (eventId: string) =>
    s.sam.request("POST", `/api/v1/agent-turns/${eventId}/retry`, {}) as Promise<Res>;
  await lose(event.eventId);
  await ok(again(event.eventId));
  const [retried] = (
    await s.su.query(
      `select payload from app.stream_events where type='agent.mention.v1' and payload->'message'->>'id'=$1
         and payload->>'eventId'<>$2`,
      [chat.message.id, event.eventId],
    )
  ).rows.map((r) => r.payload);
  expect(retried.caseBrief).toEqual(event.caseBrief);
  expect(retried.turn).toMatchObject({ tainted: true, tools: [], toolFlags: {}, memory: [] });
  await lose(retried.eventId);
  await ok(s.sam.request("POST", `${route}/${mine.id}`, { action: "accept", version: 1 }) as Promise<Res>);
  expect((await again(retried.eventId)).status).toBe(409);
});

it("preserves the commitment until both sides agree to the exact proposed date", async () => {
  const { s } = f.get();
  const original = new Date(Date.now() + 3600000).toISOString();
  const later = new Date(Date.now() + 86400000).toISOString();
  const payload = {
    requestId: randomUUID(),
    recipientId: s.samId,
    subject: "Confirm materials",
    kind: "request",
    dueAt: original,
  };
  const create = async () =>
    CoordinationCase.parse(await ok(s.victor.request("POST", route, payload) as Promise<Res>, 201));
  const c = await create();
  const decide = (who: typeof s.sam, version: number, action: string, extra = {}) =>
    who.request("POST", `${route}/${c.id}`, { action, version, ...extra }) as Promise<Res>;
  await ok(decide(s.sam, 1, "accept"));
  const propose = (v: number, proposedDueAt: string) =>
    decide(s.sam, v, "reschedule", { note: "Shipment is delayed", proposedDueAt });
  expect((await propose(2, original)).status).toBe(400);
  expect((await propose(2, new Date(0).toISOString())).status).toBe(400);
  expect(await ok(propose(2, later))).toMatchObject({ state: "at_risk", dueAt: original });
  expect((await decide(s.sam, 3, "approve")).status).toBe(409);
  expect(await ok(decide(s.victor, 3, "keep"))).toMatchObject({ state: "accepted", dueAt: original });
  await ok(propose(4, later));
  expect((await decide(s.victor, 3, "approve")).status).toBe(409);
  expect((await decide(s.victor, 5, "approve", { proposedDueAt: original })).status).toBe(400);
  expect(await ok(decide(s.victor, 5, "approve"))).toMatchObject({ state: "accepted", dueAt: later });
  expect((await create()).dueAt).toBe(later);
});

it("invalidates only the two participant streams and enforces a revoked posting grant on existing work", async () => {
  const { s } = f.get();
  const frames = async () =>
    (await s.su.query("select stream_id,payload from app.stream_events where type='coordination.changed'"))
      .rows;
  const before = await frames();
  const body = {
    requestId: randomUUID(),
    recipientId: s.samId,
    kind: "request",
    subject: "A private check",
    dueAt: null,
  };
  const create = () => s.victor.request("POST", route, body) as Promise<Res>;
  const one = CoordinationCase.parse(await ok(create(), 201));
  await ok(create(), 201);
  const after = await frames();
  expect(after).toHaveLength(before.length + 2);
  for (const user of [s.samId, s.victorId])
    expect(after).toContainEqual({ stream_id: `user:${user}`, payload: {} });
  const rule = randomUUID();
  await s.su.query(
    "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'channel.post','deny')",
    [rule, s.orgA, s.samId],
  );
  try {
    expect((await s.sam.request("POST", `${route}/${one.id}`, { action: "accept", version: 1 })).status).toBe(
      403,
    );
    expect((await s.sam.request("POST", route, { ...body, recipientId: s.victorId })).status).toBe(403);
    expect(await frames()).toHaveLength(after.length);
  } finally {
    await s.su.query("delete from app.permission_rules where id=$1", [rule]);
  }
});
