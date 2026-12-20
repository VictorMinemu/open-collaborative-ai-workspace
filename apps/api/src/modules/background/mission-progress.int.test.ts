import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { missionClient } from "../../testing-missions";
import { ok } from "../../testing-sandbox";
import { taskEvents } from "../../testing-tasks";

const f = useBackground();
it("requires the controlling turn and one progress version, verifies each reference and retains partial work on Stop", async () => {
  const { s, cardId, boardId } = f.get();
  const client = missionClient(s.sam, s.scoutId, boardId, cardId);
  const accepted = await client.accept(await client.create());
  const [event] = await taskEvents(s, accepted.taskId!);
  const progress = {
    eventId: event!.eventId,
    agentId: s.scoutId,
    expectedVersion: accepted.version,
    criterionId: accepted.plan.criteria[0]!.id,
    step: 1,
    references: [{ kind: "message", id: cardId, version: "1" }],
  };
  const send = (extra: Record<string, unknown> = {}) =>
    ok(s.cell("/missions/progress", { ...progress, requestId: randomUUID(), ...extra }));
  expect((await send({ references: [{ kind: "message", id: randomUUID(), version: "1" }] })).code).toBe(
    "invalid_evidence",
  );
  expect((await send({ references: [{ kind: "message", id: cardId, version: "edit.459" }] })).code).toBe(
    "invalid_evidence",
  );
  expect((await send({ step: 12 })).code).toBe("conflict");
  const outcomes = await Promise.all([send(), send()]);
  expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
  expect(outcomes.find((r) => !r.ok)?.code).toBe("conflict");
  const after = await client.detail(accepted);
  expect(after.version).toBe(accepted.version + 1);
  expect(after.criteria[0]?.outcome).toBe("met");
  expect((await s.sam.request("POST", `/api/v1/bot-tasks/${accepted.taskId}/stop`, {})).status).toBe(200);
  expect((await send({ expectedVersion: after.version })).code).toBe("stopped");
  expect((await client.detail(accepted)).criteria).toEqual(after.criteria);
});
