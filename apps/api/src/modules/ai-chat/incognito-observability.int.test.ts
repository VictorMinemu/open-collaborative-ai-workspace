import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { startPrivateWorld } from "../../testing-private-chat";

it("does not echo untrusted body keys, URL fields, raw provider exceptions or dialogue to logs", async () => {
  const w = await startPrivateWorld();
  try {
    const { leaseId } = await w.open(),
      marker = `[[private:${randomUUID()}]]`;
    const invalid = await w.control("turn", {
      leaseId,
      [marker]: marker,
      dialogue: [{ role: "invalid", text: marker }],
    });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.body).includes(marker)).toBe(false);
    const r = await w.turn(leaseId, `${marker} [[http:500]]`);
    const body = await r.text();
    expect(body.includes(marker)).toBe(false);
    expect(body.includes('"type":"error"')).toBe(true);
    expect(w.stack.logs.length).toBeGreaterThan(0);
    expect(w.stack.logs.some((line) => line.includes(marker))).toBe(false);
    expect(w.fake.requests()).toHaveLength(1);
    expect(await w.attempts(leaseId)).toHaveLength(1);
    // The failing provider can also cut off the browser's best-effort End request.
    // A second window still has to clear without that request or a broadcast.
    const status = await w.control("status", { leaseId });
    expect(status.body).toMatchObject({ state: "ended", generationId: null });
    expect((await w.turn(leaseId, "Try again")).status).toBe(409);
    expect(w.fake.requests()).toHaveLength(1);
  } finally {
    await w.stop();
  }
}, 180_000);
