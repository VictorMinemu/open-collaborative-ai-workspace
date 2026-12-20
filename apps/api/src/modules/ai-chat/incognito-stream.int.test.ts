import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPrivateWorld } from "../../testing-private-chat";

let w: Awaited<ReturnType<typeof startPrivateWorld>>;
beforeAll(async () => {
  w = await startPrivateWorld();
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("streams bounded text only, has no durable history or replay, and bills exactly once", async () => {
  const l = await w.open(),
    key = randomUUID(),
    marker = "volatile-" + randomUUID();
  const response = await w.turn(l.leaseId, marker, key);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const stream = await response.text();
  const lines = stream
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string });
  expect(lines.at(0)?.type).toBe("started");
  expect(lines.some((x) => x.type === "delta")).toBe(true);
  expect(lines.at(-1)?.type).toBe("done");
  expect(await w.attempts(l.leaseId)).toMatchObject([{ ordinal: 1, state: "settled", coverage: "measured" }]);
  const replay = await w.turn(l.leaseId, marker + " changed", key);
  expect(replay.status).toBe(409);
  expect((await replay.text()).includes(marker)).toBe(false);
  expect(w.fake.requests()).toHaveLength(1);
  const report = await w.su.query(
    "select kind,subject_id,conversation_id,model_id from app.ai_usage_records where requester_user_id=$1",
    [w.userId],
  );
  expect(report.rows).toMatchObject([{ kind: "invocation", conversation_id: null, model_id: "mock-1" }]);
  expect(report.rows[0].subject_id).not.toBe(l.leaseId);
  const req = JSON.stringify(w.fake.requests()[0]?.body);
  expect(req.includes(marker)).toBe(true);
  expect(w.fake.requests()[0]?.body).not.toHaveProperty("tools");
  for (const k of ["userId", "attachments", l.leaseId, "sourceIds"]) expect(req.includes(k)).toBe(false);
});
it("refuses oversize or augmented submissions before admission", async () => {
  const { leaseId } = await w.open();
  const count = w.fake.requests().length;
  for (const extra of [
    { tools: [] },
    { dialogue: [{ role: "user", text: "x".repeat(16385) }] },
    { action: "save" },
  ]) {
    const r = await w.control("turn", {
      leaseId,
      requestId: randomUUID(),
      dialogue: [{ role: "user", text: "go" }],
      ...extra,
    });
    expect(r.status).toBe(400);
  }
  expect(w.fake.requests()).toHaveLength(count);
  expect(await w.attempts(leaseId)).toHaveLength(0);
});
