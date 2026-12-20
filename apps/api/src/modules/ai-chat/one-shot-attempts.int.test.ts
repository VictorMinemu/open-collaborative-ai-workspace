import { afterAll, beforeAll, expect, it } from "vitest";
import { invocationFixture } from "./testing-invocation";

let f: Awaited<ReturnType<typeof invocationFixture>>;
beforeAll(async () => {
  f = await invocationFixture();
});
afterAll(async () => {
  await f?.stop();
});
it("the original title lookup and the numeric attempt point to one immutable receipt", async () => {
  const first = await f.create("Make a launch checklist.");
  const rows = await f.wait(first.id, 2);
  expect(rows.filter((row) => row.producer === "title")).toMatchObject([
    { kind: "title", ordinal: 1, requester_user_id: f.userId, state: "settled" },
  ]);
  expect(
    (
      await f.su.query("select kind from app.ai_usage_records where generation_id=$1 order by kind", [
        first.id,
      ])
    ).rows,
  ).toEqual([{ kind: "chat" }, { kind: "title" }]);
});
