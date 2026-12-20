import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startSecondInstance } from "../../testing-ai";
import { startPrivateWorld } from "../../testing-private-chat";
import { ok } from "../../testing-sandbox";

let w: Awaited<ReturnType<typeof startPrivateWorld>>;
let second: Awaited<ReturnType<typeof startSecondInstance>>;
beforeAll(async () => {
  w = await startPrivateWorld();
  second = await startSecondInstance(w.stack);
}, 180_000);
afterAll(async () => {
  await second?.stop();
  await w?.stop();
});
it("an acknowledged cross-instance Stop cancels only the named generation, and End revokes the lease", async () => {
  const { leaseId } = await w.open();
  async function slow() {
    const r = await w.turn(leaseId, "[[slow]]", randomUUID(), second.baseUrl);
    expect(r.status).toBe(200);
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    let s = "";
    while (!s.includes('"type":"delta"')) {
      const { done, value } = await reader.read();
      if (done) break;
      s += value;
    }
    const generationId = JSON.parse(s.split("\n")[0]!)?.generationId as string;
    expect(generationId).toBeTruthy();
    const finish = async () => {
      let chunks = 0;
      for (;;) {
        const { done } = await reader.read();
        if (done) return chunks;
        chunks++;
      }
    };
    return { generationId, finish };
  }
  const first = await slow();
  const busy = await w.turn(leaseId, "a concurrent request");
  expect(busy.status).toBe(409);
  await ok(w.control("stop", { leaseId, generationId: first.generationId }));
  expect(await first.finish()).toBeLessThan(32);
  const next = await slow();
  await ok(w.control("stop", { leaseId, generationId: first.generationId }));
  expect((await ok(w.control("status", { leaseId }))).generationId).toBe(next.generationId);
  await ok(w.control("end", { leaseId }));
  await next.finish();
  expect((await ok(w.control("status", { leaseId }))).state).toBe("ended");
  expect(await w.attempts(leaseId)).toHaveLength(2);
});
it("a disappearing owner causes a hard close even when a heartbeat is the only control", async () => {
  const { leaseId } = await w.open();
  const r = await w.turn(leaseId, "[[slow]]", randomUUID(), second.baseUrl);
  expect(r.status).toBe(200);
  const reader = r.body!.getReader();
  await reader.read();
  await reader.cancel();
  await expect
    .poll(async () => (await ok(w.control("status", { leaseId }))).state, { timeout: 5000 })
    .toBe("ended");
});
