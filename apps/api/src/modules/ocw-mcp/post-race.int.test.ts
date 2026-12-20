import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFixture } from "../../testing-ocw-mcp";
import { ok } from "../../testing-tool-approvals";

const setup = workspaceFixture();
it("coalesces identical retries and binds even a concurrent cross-destination attempt to one receipt", async () => {
  const { f, dispatch, id, post, client, link } = await setup();
  const second = await ok(
    f.victor.request("POST", "/api/v1/channels", {
      name: `other-${randomUUID().slice(0, 8)}`,
      visibility: "private",
    }),
  );
  await ok(f.victor.request("POST", `/api/v1/channels/${second.id}/members`, { kind: "user", id: f.samId }));
  const targets = [
    { kind: "conversation" as const, id },
    { kind: "conversation" as const, id: second.id as string },
  ];
  const parentId = await post("Reply here");
  const request = { conversationId: id, body: "A reliable retry", clientMessageId: randomUUID() };
  const call = (patch: object = {}, auth = client(targets)) =>
    dispatch("post", { ...request, ...patch }, auth);
  const [one, two] = await Promise.all([call(), call()]);
  expect(one).toMatchObject({ status: "ok", result: { state: "accepted" } });
  expect(two).toEqual(one);
  for (const patch of [{ conversationId: second.id }, { body: "A different message" }, { parentId }])
    expect(await call(patch)).toEqual({ status: "conflict" });
  expect(await call({}, client(targets, f.victorId))).toEqual({ status: "conflict" });
  expect(await call({}, client(targets, undefined, undefined, { ...link, linkId: randomUUID() }))).toEqual({
    status: "conflict",
  });
  expect(await dispatch("post", request)).toEqual({ status: "conflict" });
  const clientMessageId = randomUUID();
  const race = await Promise.all([
    call({ clientMessageId }),
    call({ clientMessageId, conversationId: second.id }),
  ]);
  expect(race.map((r) => r.status).sort()).toEqual(["conflict", "ok"]);
  const rows = (
    await f.su.query("select client_message_id from app.messages where client_message_id=any($1::text[])", [
      [request.clientMessageId, clientMessageId],
    ])
  ).rows;
  expect(rows).toHaveLength(2);
  const receipts = (
    await f.su.query("select * from app.mcp_call_receipts where invocation_id=any($1::uuid[])", [
      [request.clientMessageId, clientMessageId],
    ])
  ).rows;
  expect(receipts).toHaveLength(2);
  expect(JSON.stringify(receipts)).not.toContain(request.body);
  await f.su.query("delete from app.conversation_members where conversation_id=$1 and member_id=$2", [
    id,
    f.samId,
  ]);
  expect(await call()).toEqual({ status: "denied" });
});
it("does not adopt an existing web message or turn a read into permission to publish", async () => {
  const { f, id, dispatch, client } = await setup();
  const args = { body: "Only here", clientMessageId: randomUUID() };
  await ok(f.sam.request("POST", `/api/v1/conversations/${id}/messages`, args));
  expect(await dispatch("post", { ...args, conversationId: id }, client())).toEqual({ status: "conflict" });
  const write = { ...args, conversationId: id, clientMessageId: randomUUID() };
  const first = await dispatch("post", write);
  expect(first).toMatchObject({ status: "ok" });
  expect(await dispatch("read", { conversationId: id })).toMatchObject({ status: "ok" });
  expect(await dispatch("post", write)).toEqual(first);
  expect(await dispatch("post", { ...write, clientMessageId: randomUUID() })).toEqual({ status: "denied" });
});
