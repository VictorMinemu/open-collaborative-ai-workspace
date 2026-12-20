import { randomUUID } from "node:crypto";
import { MissionView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { exampleMission } from "../../testing-missions";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
it("pins a real root and the current readership, with no turn, charge or task before consent", async () => {
  const { s, boardId, channelId, cardId } = f.get();
  const payload = {
    conversationId: boardId,
    rootMessageId: cardId,
    requestId: randomUUID(),
    plan: exampleMission(5),
  };
  const path = `/api/v1/background/${s.scoutId}/missions`;
  const post = (body: unknown) => s.sam.request("POST", path, body) as Promise<Res>;
  const counts = async () =>
    (
      await s.su.query(
        "select (select count(*) from app.agent_turns) as turns,(select count(*) from app.bot_tasks) as tasks,(select count(*) from app.agent_usage_daily) as usage",
      )
    ).rows[0];
  const baseline = await counts();
  expect((await post({ ...payload, requesterId: s.samId })).status).toBe(400);
  expect((await post({ ...payload, conversationId: channelId })).status).toBe(404);
  expect((await post({ ...payload, rootMessageId: null })).status).toBe(404);
  expect((await post({ ...payload, plan: exampleMission(6) })).status).toBe(400);
  const draft = MissionView.parse(await ok(post(payload), 201));
  expect(draft).toMatchObject({
    status: "draft",
    taskId: null,
    revision: 1,
    canDecide: true,
    rootMessageId: cardId,
  });
  expect(await ok(post(payload), 201)).toEqual(draft);
  await ok(
    s.victor.request("POST", `/api/v1/channels/${boardId}/members`, {
      kind: "user",
      id: s.alexId,
    }) as Promise<Res>,
  );
  const detail = `/api/v1/missions/${draft.id}`;
  expect(await ok(s.sam.request("GET", detail) as Promise<Res>)).toMatchObject({ canDecide: false });
  expect(
    (
      await s.sam.request("POST", `${detail}/decisions`, {
        requestId: randomUUID(),
        action: "accept",
        expectedVersion: draft.version,
        actionHash: draft.actionHash,
      })
    ).status,
  ).toBe(409);
  expect(await counts()).toEqual(baseline);
  await s.su.query("update app.messages set deleted_at=now(),body='' where id=$1", [cardId]);
  expect((await s.sam.request("GET", detail)).status).toBe(404);
});
