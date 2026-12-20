import { expect, it } from "vitest";
import { keysFixture, syntheticFinding } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";

const fixture = keysFixture();
it("blocks an edit without creating a revision or exposing an inaccessible message", async () => {
  const { sam, eve, su, dm } = fixture();
  const { id } = await ok(
    sam.request("POST", `/api/v1/conversations/${dm}/messages`, { body: "A question" }),
  );
  const url = `/api/v1/messages/${id}`;
  await ok(sam.request("PATCH", url, { body: "One question" }));
  const rejected = await sam.request("PATCH", url, { body: syntheticFinding() });
  expect(rejected.status).toBe(400);
  expect(rejected.body).toMatchObject({ error: { code: "secret_detected" } });
  expect((await eve.request("PATCH", url, { body: syntheticFinding() })).status).toBe(404);
  expect(
    (await su.query("select count(*) as n from app.message_versions where message_id=$1", [id])).rows[0].n,
  ).toBe("1");
});
it("checks the first agent message before creating a title, conversation, or turn", async () => {
  const { sam, eve, su } = fixture();
  const { agent } = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  const url = `/api/v1/agents/${agent.id}/chats`;
  await ok(sam.request("POST", url, { body: "Help with this file" }));
  const count = async () =>
    (await su.query("select count(*) as n from app.conversations where kind='agent_chat'")).rows[0].n;
  const before = await count();
  expect((await sam.request("POST", url, { body: syntheticFinding() })).status).toBe(400);
  expect((await eve.request("POST", url, { body: syntheticFinding() })).status).toBe(404);
  expect(await count()).toEqual(before);
});
