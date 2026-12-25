import { randomUUID } from "node:crypto";
import { BRIEF_REQUEST, CoordinationCase, PreparationStatus } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const fixture = useBackground();

it("binds proactive private turns to current, recipient-only, pending grant entries even at quota", async () => {
  const { s, core, personal } = fixture.get();
  const start = async () =>
    PreparationStatus.parse(
      await ok(
        s.sam.request("POST", "/api/v1/preparation?window=true", {
          enabled: true,
          requestId: randomUUID(),
          agentId: personal,
        }) as Promise<Res>,
      ),
    );
  const send = async (kind = "request") =>
    CoordinationCase.parse(
      await ok(
        s.victor.request("POST", "/api/v1/coordination", {
          kind,
          subject: "Confirm delivery",
          recipientId: s.samId,
          dueAt: null,
          requestId: randomUUID(),
        }) as Promise<Res>,
        201,
      ),
    );
  const before = await send();
  const grant = await start();
  expect(grant.window?.agentId).toBe(personal);
  const preparationId = grant.window!.id;
  expect(await ok(s.sam.request("GET", "/api/v1/preparation") as Promise<Res>)).not.toHaveProperty("window");
  expect(await ok(s.sam.request("GET", "/api/v1/preparation?window=true") as Promise<Res>)).toMatchObject({
    window: grant.window,
  });
  const begin = (id: string, window = preparationId, who = s.sam, agent = personal) =>
    who.request("POST", `/api/v1/agents/${agent}/chats`, {
      caseRef: { id, version: 1, preparationId: window },
      body: BRIEF_REQUEST,
      clientMessageId: randomUUID(),
      mentions: [],
    }) as Promise<Res>;
  const notice = await send("notice");
  const one = await send();
  expect((await begin(one.id)).status).toBe(409);
  const two = await send();
  const three = await send();
  await core.jobs.drain("background.source");
  expect((await begin(before.id)).status).toBe(409);
  expect((await begin(notice.id)).status).toBe(409);
  expect((await begin(one.id, randomUUID())).status).toBe(409);
  expect((await begin(one.id, preparationId, s.eve)).status).toBe(404);
  const foreign = await ok(
    s.eve.request("POST", "/api/v1/agents/personal", { name: "Quill" }) as Promise<Res>,
  );
  expect((await begin(one.id, preparationId, s.eve, foreign.agent.id)).status).toBe(409);
  expect(
    await ok(s.eve.request("GET", "/api/v1/preparation?window=true") as Promise<Res>),
  ).not.toHaveProperty("window");
  const other = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Other" }) as Promise<Res>);
  expect((await begin(one.id, preparationId, s.sam, other.agent.id)).status).toBe(409);
  const [first, retry] = await Promise.all([ok(begin(three.id)), ok(begin(three.id))]);
  expect(first.chat.privateBrief).toBe(true);
  expect(first.chat.id).toBe(retry.chat.id);
  expect(first.message.id).toBe(retry.message.id);
  const manual = await ok(
    s.sam.request("POST", `/api/v1/agents/${personal}/chats`, {
      caseRef: { id: three.id, version: 1 },
      body: BRIEF_REQUEST,
      clientMessageId: randomUUID(),
      mentions: [],
    }) as Promise<Res>,
  );
  expect(manual.message.id).toBe(first.message.id);
  expect(
    (
      await s.su.query(
        "select 1 from app.stream_events where type='agent.mention.v1' and payload->'message'->>'id'=$1",
        [first.message.id],
      )
    ).rowCount,
  ).toBe(1);
  expect((await s.victor.request("GET", `/api/v1/agent-chats/${first.chat.id}`)).status).toBe(404);
  await ok(
    s.sam.request("POST", `/api/v1/coordination/${one.id}`, { action: "accept", version: 1 }) as Promise<Res>,
  );
  expect((await begin(one.id)).status).toBe(409);
  await ok(s.sam.request("POST", "/api/v1/preparation", { enabled: false }) as Promise<Res>);
  expect((await begin(two.id)).status).toBe(409);
  const second = await start();
  const later = await send();
  await core.jobs.drain("background.source");
  expect((await begin(later.id)).status).toBe(409);
  await s.su.query(
    "update app.preparation_grants set started_at=now()-interval '31 minutes', expires_at=now()-interval '1 minute' where owner_user_id=$1 and revoked_at is null",
    [s.samId],
  );
  expect((await begin(later.id, second.window!.id)).status).toBe(409);
});
