import { randomUUID } from "node:crypto";
import { CoordinationCase, SourceProof } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
const route = "/api/v1/coordination";
async function request() {
  const { s } = f.get();
  return CoordinationCase.parse(
    await ok(
      s.victor.request("POST", route, {
        requestId: randomUUID(),
        kind: "request",
        recipientId: s.samId,
        subject: "Check the delivery",
        dueAt: null,
      }) as Promise<Res>,
      201,
    ),
  );
}
it("rechecks private board facts across changes, retries and revocation, without signing off", async () => {
  const { s, personal, cardId, boardId } = f.get();
  const item = await request();
  const path = `${route}/${item.id}/source-proof`;
  const read = async () => SourceProof.parse(await ok(s.sam.request("GET", path) as Promise<Res>));
  const post = (body: unknown) => s.sam.request("POST", path, body) as Promise<Res>;
  const payload = {
    action: "bind",
    caseVersion: 1,
    version: 0,
    agentId: personal,
    source: { kind: "board", id: cardId },
    sourceVersion: "1",
    matched: false,
  };
  expect((await read()).status).toBe("unbound");
  for (const person of [s.eve, s.alex]) expect((await person.request("GET", path)).status).toBe(404);
  expect((await post({ ...payload, source: { kind: "board", id: randomUUID() } })).status).toBe(404);
  expect((await post({ ...payload, matched: true })).status).toBe(409);
  expect((await post({ ...payload, userId: s.victorId })).status).toBe(400);
  for (const person of [s.eve, s.alex, s.victor])
    expect((await person.request("POST", path, payload)).status).toBe(404);
  const [one, two] = await Promise.all([post(payload), post(payload)]);
  expect([one.status, two.status].sort()).toEqual([200, 409]);
  expect(await read()).toMatchObject({ status: "pending", version: 1, caseVersion: 1 });
  expect(await ok(s.victor.request("GET", path) as Promise<Res>)).toMatchObject({ status: "unbound" });
  const columnId = (
    await s.su.query(
      "select id from app.board_columns where conversation_id=$1 and category='done' limit 1",
      [boardId],
    )
  ).rows[0].id;
  await ok(
    s.sam.request("PATCH", `/api/v1/boards/${boardId}/cards/${cardId}`, {
      move: { columnId, afterCardId: null },
      expectedVersion: 1,
    }) as Promise<Res>,
  );
  expect(await read()).toMatchObject({ status: "changed", sourceVersion: "2" });
  expect((await post({ ...payload, version: 1 })).status).toBe(409);
  expect((await post({ ...payload, version: 1, sourceVersion: "2" })).status).toBe(409);
  await ok(post({ ...payload, version: 1, sourceVersion: "2", matched: true }));
  expect(await read()).toMatchObject({ status: "observed", caseVersion: 1 });
  const canceled = await request();
  const second = `${route}/${canceled.id}/source-proof`;
  const observed = { ...payload, sourceVersion: "2", matched: true };
  await ok(s.sam.request("POST", second, observed) as Promise<Res>);
  await ok(
    s.victor.request("POST", `${route}/${canceled.id}`, {
      action: "withdraw",
      version: 1,
      note: "",
    }) as Promise<Res>,
  );
  expect(await ok(s.sam.request("GET", second) as Promise<Res>)).toEqual({
    status: "unavailable",
    version: 1,
    caseVersion: 2,
  });
  expect((await s.sam.request("POST", second, { ...observed, version: 1, caseVersion: 2 })).status).toBe(404);
  await ok(
    s.sam.request("POST", `${route}/${item.id}`, { action: "accept", note: "", version: 1 }) as Promise<Res>,
  );
  expect(await read()).toMatchObject({ status: "changed", caseVersion: 2 });
  await ok(s.sam.request("DELETE", `/api/v1/messages/${cardId}`) as Promise<Res>);
  expect(await read()).toEqual({ status: "unavailable", version: 2, caseVersion: 2 });
  await ok(post({ action: "withdraw", version: 2, caseVersion: 2 }));
  expect(await read()).toEqual({ status: "unbound", version: 3, caseVersion: 2 });
  expect((await post({ ...payload, caseVersion: 2 })).status).toBe(409);
});
it("only considers committed signed events, rejects replay and forgets revoked endpoints", async () => {
  const { s, core, feed } = f.get();
  const agentId = String(
    (await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)).agent
      .id,
  );
  const item = await request();
  const path = `${route}/${item.id}/source-proof`;
  const read = async () => SourceProof.parse(await ok(s.victor.request("GET", path) as Promise<Res>));
  const post = (body: unknown) => s.victor.request("POST", path, body) as Promise<Res>;
  const preview = { action: "preview", caseVersion: 1, agentId, source: { kind: "webhook", id: feed.id } };
  const bind = { ...preview, action: "bind", matched: false, sourceVersion: null, version: 0 };
  expect((await s.sam.request("POST", path, preview)).status).toBe(404);
  await feed.send({ tamper: true });
  expect(await ok(post(preview))).toMatchObject({ status: "pending", sourceVersion: null });
  await ok(post(bind));
  const id = randomUUID();
  await feed.send({ id });
  await core.jobs.drain("automation.inbound");
  const changed = await read();
  if (changed.status !== "changed") throw new Error("New event was not detected");
  expect(JSON.stringify(changed)).not.toMatch(
    /Arrival|signature|externalId|token|body|sender|subject|http:/i,
  );
  await ok(post({ ...bind, version: 1, sourceVersion: changed.sourceVersion, matched: true }));
  await feed.send({ id });
  await core.jobs.drain("automation.inbound");
  expect(await read()).toMatchObject({
    status: "observed",
    version: 2,
    sourceVersion: changed.sourceVersion,
  });
  await feed.send();
  await core.jobs.drain("automation.inbound");
  expect((await read()).status).toBe("changed");
  await s.su.query("update app.webhook_endpoints set deleted_at=now() where automation_id=$1", [feed.id]);
  expect(await read()).toEqual({ status: "unavailable", version: 2, caseVersion: 1 });
});
