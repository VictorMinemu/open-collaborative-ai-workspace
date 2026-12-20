import { randomUUID } from "node:crypto";
import { BackgroundTaskView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { missionClient } from "../../testing-missions";
import { ok, type Res } from "../../testing-sandbox";
import { continueAs, finishAs, setTask, taskEvents } from "../../testing-tasks";

const f = useBackground();
it.each(["budget_time", "budget_turns"] as const)("retains the partial mission after %s", async (cause) => {
  const { s, boardId, cardId } = f.get();
  const client = missionClient(s.sam, s.scoutId, boardId, cardId);
  const accepted = await client.accept(await client.create());
  const [turn] = await taskEvents(s, accepted.taskId!);
  const check = await ok(
    s.cell("/missions/progress", {
      eventId: turn!.eventId,
      agentId: s.scoutId,
      requestId: randomUUID(),
      expectedVersion: accepted.version,
      step: 1,
      criterionId: accepted.plan.criteria[0]!.id,
      references: [{ kind: "message", id: cardId, version: "1" }],
    }),
  );
  expect(check.met).toBe(1);
  await setTask(
    s,
    accepted.taskId!,
    cause === "budget_time"
      ? { deadline_at: new Date(Date.now() - 60000), started_at: new Date(Date.now() - 3600000) }
      : { turns_used: accepted.maxTurns },
  );
  expect((await ok(continueAs(s, turn!))).code).toBe(cause);
  const ended = await client.detail(accepted);
  expect(ended.outcome).toBe(cause);
  expect(ended.finishedAt).toBeTruthy();
  expect(ended.taskMessageId).toBeTruthy();
  expect(ended.requester).toBe(true);
  expect(ended.conversationKind).toBe("channel");
  expect(ended.criteria.map((c) => c.outcome)).toEqual(["met", "pending", "pending"]);
});
it("holds a mission open when evidence changes, verifies every criterion again at finish and scopes the detail", async () => {
  const { s, cardId, boardId } = f.get();
  const client = missionClient(s.sam, s.scoutId, boardId, cardId);
  const accepted = await client.accept(await client.create());
  const [turn] = await taskEvents(s, accepted.taskId!);
  const path = `/api/v1/bot-tasks/${accepted.taskId}/background`;
  const finish = () => ok(finishAs(s, turn!, { outcome: "done", summary: "Release verified." }));
  const detail = async () => BackgroundTaskView.parse(await ok(s.sam.request("GET", path) as Promise<Res>));
  expect((await finish()).code).toBe("mission_incomplete");
  expect((await s.eve.request("GET", path)).status).toBe(404);
  expect((await s.alex.request("GET", path)).status).toBe(404);
  let expectedVersion = accepted.version;
  async function checkAll(version: string) {
    for (const c of accepted.plan.criteria) {
      const result = await ok(
        s.cell("/missions/progress", {
          eventId: turn!.eventId,
          agentId: s.scoutId,
          requestId: randomUUID(),
          expectedVersion,
          step: 2,
          criterionId: c.id,
          references: [{ kind: "message", id: cardId, version }],
        }),
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expectedVersion = result.version;
    }
  }
  await checkAll("1");
  const shared = BackgroundTaskView.parse(await ok(s.victor.request("GET", path) as Promise<Res>));
  expect(shared.mission).toMatchObject({
    canDecide: false,
    taskId: accepted.taskId,
    requester: false,
    agentName: "Agent",
  });
  await s.su.query("update app.messages set edited_at=to_timestamp(2012345678) where id=$1", [cardId]);
  expect((await detail()).mission?.criteria.every((c) => c.outcome === "changed")).toBe(true);
  expect((await finish()).code).toBe("mission_incomplete");
  await checkAll("edit.2012345678000000");
  expect(await finish()).toMatchObject({ ok: true, status: "done" });
  expect((await detail()).mission).toMatchObject({ taskStatus: "done", outcome: "done" });
});
