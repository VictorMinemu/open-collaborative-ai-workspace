import { afterAll, beforeAll, expect, it } from "vitest";
import { invocationFixture } from "./testing-invocation";

let f: Awaited<ReturnType<typeof invocationFixture>>;
beforeAll(async () => {
  f = await invocationFixture();
});
afterAll(async () => {
  await f?.stop();
});
it("counts a product request once, records independent model calls, and keeps the actor on regenerate", async () => {
  const first = await f.create("Write a short answer.");
  const rows = await f.wait(first.id, 2);
  expect(rows.map((r) => r.kind)).toEqual(["chat", "title"]);
  expect(rows.every((r) => r.requester_user_id === f.userId && r.generation_id === first.id)).toBe(true);
  const again = await f.user.request("POST", `/api/v1/ai-chats/${first.chat}/regenerate`, {});
  expect(again.status).toBe(201);
  const next = (again.body as { generation: { id: string } }).generation.id;
  expect(next).not.toBe(first.id);
  expect((await f.wait(next, 1))[0].kind).toBe("chat");
  const daily = await f.su.query("select generations from app.ai_usage_daily where user_id=$1", [f.userId]);
  expect(daily.rows).toEqual([{ generations: 2 }]);
});
it("an interrupted first byte cannot be spent twice or repriced as an exact zero", async () => {
  const a = await f.create("One very slow answer. [[slow]]");
  await expect.poll(async () => (await f.receipts(a.id)).length, { timeout: 15_000 }).toBe(1);
  const stopped = await f.user.request("POST", `/api/v1/ai-chats/${a.chat}/generations/${a.id}/stop`, {});
  expect(stopped.status).toBe(202);
  await expect
    .poll(async () => (await f.receipts(a.id))[0]?.state, { timeout: 15_000 })
    .not.toBe("dispatched");
  const rows = await f.receipts(a.id);
  expect(rows.filter((r) => r.producer === "chat")).toHaveLength(1);
  expect(["in_doubt", "settled", "cancelled"]).toContain(rows[0].state);
  if (rows[0].coverage === "unavailable") expect(rows[0].cost_micros_usd).toBeNull();
});
