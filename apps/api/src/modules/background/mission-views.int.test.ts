import { randomUUID } from "node:crypto";
import { MissionList, MissionView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { exampleMission } from "../../testing-missions";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
it("preserves old terms, scopes list and decisions to the requester and serializes competing edits", async () => {
  const { s } = f.get();
  const path = `/api/v1/background/${s.scoutId}/missions`;
  const payload = {
    conversationId: s.samDm,
    rootMessageId: null,
    requestId: randomUUID(),
    plan: exampleMission(),
  };
  const draft = MissionView.parse(await ok(s.sam.request("POST", path, payload) as Promise<Res>, 201));
  expect(draft).toMatchObject({
    requester: true,
    conversationKind: "dm",
    occupied: false,
    taskMessageId: null,
    finishedAt: null,
  });
  expect(draft.agentName).toBeTruthy();
  const item = `/api/v1/missions/${draft.id}`;
  const decision = {
    requestId: randomUUID(),
    action: "decline",
    actionHash: draft.actionHash,
    expectedVersion: draft.version,
  };
  for (const who of [s.victor, s.alex, s.eve]) {
    expect((await who.request("GET", item)).status).toBe(404);
    expect((await who.request("POST", `${item}/decisions`, decision)).status).toBe(404);
  }
  expect(MissionList.parse(await ok(s.victor.request("GET", path) as Promise<Res>)).items).toEqual([]);
  expect(MissionList.parse(await ok(s.sam.request("GET", `${path}?limit=1`) as Promise<Res>)).items).toEqual([
    draft,
  ]);
  expect((await s.sam.request("POST", path, { ...payload, plan: exampleMission() })).status).toBe(409);
  const edits = [1, 2].map((i) => ({
    requestId: randomUUID(),
    expectedVersion: 1,
    plan: { ...payload.plan, assumptions: [`Review ${i}`] },
  }));
  const responses = await Promise.all(edits.map((body) => s.sam.request("PATCH", item, body)));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const next = MissionView.parse(await ok(s.sam.request("GET", item) as Promise<Res>));
  expect(next.actionHash).not.toBe(draft.actionHash);
  expect(next.revision).toBe(2);
  expect((await s.sam.request("POST", `${item}/decisions`, decision)).status).toBe(409);
  const decline = { ...decision, expectedVersion: next.version, actionHash: next.actionHash };
  for (let i = 0; i < 2; i++)
    expect(await ok(s.sam.request("POST", `${item}/decisions`, decline) as Promise<Res>)).toMatchObject({
      status: "declined",
      taskId: null,
      canDecide: false,
    });
  expect(
    (await s.sam.request("PATCH", item, { ...edits[0], expectedVersion: 3, requestId: randomUUID() })).status,
  ).toBe(409);
  expect(
    (
      await s.su.query("select plan from app.mission_revisions where mission_id=$1 order by revision", [
        draft.id,
      ])
    ).rows,
  ).toEqual([{ plan: draft.plan }, { plan: next.plan }]);
});
