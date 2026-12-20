import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext, salesChannel } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { loadGrowthEvidence, verifyEvidence } from "./evidence";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("proves the intersection of every team reader and reviewer before reading shared text and on reuse", async () => {
  const { night, asOwner, deps, enroll } = growthContext(s);
  await enroll({ sharedScopeId: s.ids.teamScope });
  const message = await s.post("Same audience");
  const privateId = await s.post("Never public", { conv: s.conv.dm });
  await s.su.query("update app.agent_turns set done_at=now() where message_id=$1", [privateId]);
  await s.post("Unbounded", { conv: s.conv.general });
  await s.su.query("update app.conversations set unit_id=$1 where id=$2", [s.sales, s.conv.general]);
  const run = await night();
  const shared = () => asOwner((tx) => loadGrowthEvidence(tx, deps, run, "shared"));
  expect(await shared()).toBeNull();
  await salesChannel(s);
  const pack = await shared();
  expect(pack?.sources.map((r) => r.text)).toEqual(["Same audience"]);
  expect(JSON.stringify(pack)).not.toContain("Never public");
  const check = () => asOwner((tx) => verifyEvidence(tx, deps, run, "shared", pack!.sources));
  expect(await check()).toBe(true);
  await s.su.query("delete from app.conversation_members where conversation_id=$1 and member_id=$2", [
    s.conv.ventas,
    s.liaId,
  ]);
  expect(await check()).toBe(false);
  expect(await shared()).toBeNull();
  await salesChannel(s);
  expect(await check()).toBe(true);
  await ok(
    s.ana.request("PATCH", `/api/v1/messages/${message}`, {
      body: "A different note",
      learningInput: { kind: "typed" },
    }),
  );
  expect(await check()).toBe(false);
  await enroll({ enabled: false, expectedVersion: 1, sharedScopeId: s.ids.teamScope });
  expect(await shared()).toBeNull();
});
