import { expect, it } from "vitest";
import { growthBarrier, startGrowthWorld } from "./testing-memory-growth";

it("the real memory service distinguishes a clean owner, a restricted folder, a peer, an admin and a different tenant", async () => {
  const s = await startGrowthWorld();
  try {
    const file = (id: string) => `/api/v1/memory/files/${id}`;
    expect((await s.ana.request("GET", file(s.ids.anaMemory))).status).toBe(200);
    for (const who of [s.mia, s.sam, s.lia, s.leo])
      expect((await who.request("GET", file(s.ids.anaMemory))).status).toBe(404);
    expect((await s.mia.request("GET", file(s.ids.miaMemory))).status).toBe(200);
    expect((await s.ana.request("GET", file(s.ids.hrMemory))).status).toBe(200);
    const barrier = growthBarrier();
    const reader = barrier.block().then(() => s.ana.request("GET", file(s.ids.hrMemory)));
    await barrier.ready;
    await s.denyFolder("HR/");
    barrier.release();
    expect((await reader).status).toBe(404);
    expect((await s.lia.request("GET", file(s.ids.hrMemory))).status).toBe(200);
    expect(await s.post("Send a short report")).toMatch(/^[0-9a-f-]{36}$/u);
    expect(s.requests()).toEqual([]);
  } finally {
    await s.stop();
  }
});
