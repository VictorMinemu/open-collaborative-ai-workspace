import { randomUUID } from "node:crypto";
import { MissionView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { exampleMission, missionClient } from "../../testing-missions";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
it("serializes two matching accepts and rejects stale changes, peers, declined plans and an occupied thread", async () => {
  const { s, personal, dm } = f.get();
  const client = missionClient(s.sam, personal, dm);
  const draft = await client.create();
  for (const other of [s.alex, s.victor, s.eve])
    expect((await missionClient(other, personal, dm).decide(draft)).status).toBe(404);
  const revised = MissionView.parse(
    await ok(
      s.sam.request("PATCH", client.path(draft), {
        requestId: randomUUID(),
        expectedVersion: draft.version,
        plan: exampleMission(5),
      }) as Promise<Res>,
    ),
  );
  expect((await client.decide(draft)).status).toBe(409);
  const [one, two] = await Promise.all([client.accept(revised), client.accept(revised)]);
  expect(one).toEqual(two);
  expect(one).toMatchObject({
    status: "accepted",
    revision: 2,
    version: 3,
    taskStatus: "running",
    remainingTurns: one.maxTurns - 1,
  });
  expect(one.taskId).toBeTruthy();
  expect((await client.decide(revised, "decline")).status).toBe(409);
  const busy = await client.create();
  expect((await client.decide(busy)).status).toBe(409);
  expect(await client.detail(busy)).toMatchObject({ status: "draft", canDecide: true, occupied: true });
  await ok(client.decide(busy, "decline"));
  expect((await client.decide(busy)).status).toBe(409);
  expect(
    (await s.su.query("select count(*)::int as n from app.bot_tasks where agent_id=$1", [personal])).rows[0]
      .n,
  ).toBe(1);
});
it("an audience change or exhausted admission cap leaves the same draft for review", async () => {
  const { s, boardId, cardId } = f.get();
  const client = missionClient(s.sam, s.scoutId, boardId, cardId);
  const review = await client.create();
  await ok(s.victor.request("PUT", "/api/v1/bot-policy", { tasks: { maxRunning: 0 } }) as Promise<Res>);
  expect((await client.decide(review)).status).toBe(409);
  expect((await client.detail(review)).status).toBe("draft");
  await ok(s.victor.request("PUT", "/api/v1/bot-policy", { tasks: { maxRunning: 100 } }) as Promise<Res>);
  await ok(
    s.victor.request("POST", `/api/v1/channels/${boardId}/members`, {
      kind: "user",
      id: s.alexId,
    }) as Promise<Res>,
  );
  expect((await client.decide(review)).status).toBe(409);
  expect((await client.detail(review)).canDecide).toBe(false);
});
