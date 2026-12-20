import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { changedObject, returning, returnStack } from "./testing-result";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor, stopPath } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await returnStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
it("keeps a validated early result private until Stop and recovers the identical receipt after a lost response", async () => {
  const r = await returning(f);
  const { g, route, claim, proof, stop, id } = r;
  expect((await f.post(route + "prepare", claim)).status).toBe(404);
  expect((await f.server(route + "prepare", { ...claim, handoffId: randomUUID() })).ok).toBe(false);
  expect((await f.server(route + "complete", claim)).ok).toBe(false);
  await r.upload();
  const first = await f.server(route + "complete", claim);
  expect(first.status).toBe(200);
  const receipt = await first.json();
  expect(receipt).toMatchObject({ handoffId: id, retained: true, empty: false });
  const second = await f.server(route + "complete", claim);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(receipt);
  expect(
    (await f.server(route + "complete", { ...claim, content: changedObject("different").content })).ok,
  ).toBe(false);
  expect(await leaseFor(f, g)).toMatchObject({
    phase: "closing",
    disposition: "waiting",
    handoff_id: id,
    released_at: null,
  });
  const list = await f.owner.request("GET", "/api/v1/local-folders/sessions");
  expect(list.body).toMatchObject({ sessions: [{ resultId: null, expiresAt: null }] });
  expect((await f.operator.client.request("GET", "/api/v1/local-folders/sessions")).body).toEqual({
    sessions: [],
  });
  const rows = (
    await f.seed.query("select * from app.local_folder_results where preparation_id=$1", [g.preparationId])
  ).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ handoff_id: id, owner_user_id: f.ownerId, sha256: claim.content.sha256 });
  expect((await f.server(stopPath(stop.stopId) + "stopped", proof)).status).toBe(200);
  const replay = await f.server(route + "complete", claim);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
}, 90000);
it("retains the service copy and declines a corrupt ZIP despite an internally matching object hash", async () => {
  const r = await returning(f, "damage");
  await r.upload();
  expect((await f.server(stopPath(r.stop.stopId) + "stopped", r.proof)).status).toBe(200);
  expect((await f.server(r.route + "complete", r.claim)).ok).toBe(false);
  expect(await leaseFor(f, r.g)).toMatchObject({ phase: "stopped", released_at: null, handoff_id: null });
  expect(
    (
      await f.seed.query("select id from app.local_folder_results where preparation_id=$1", [
        r.g.preparationId,
      ])
    ).rows,
  ).toHaveLength(0);
}, 60000);
it("persists an explicit verified no-change handoff and refuses a substituted empty claim", async () => {
  const r = await returning(f, "empty");
  expect((await f.server(r.route + "prepare", { ...r.claim, content: null })).ok).toBe(false);
  await r.upload();
  const result = await f.server(r.route + "complete", r.claim);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ retained: true, handoffId: r.id, empty: true });
  const row = await f.seed.query(
    "select bytes,object_id from app.local_folder_results where preparation_id=$1",
    [r.g.preparationId],
  );
  expect(row.rows).toEqual([{ bytes: 0, object_id: null }]);
}, 60000);

it("accepts exactly the canonical Unicode name flag and checks the result index against the original", async () => {
  const r = await returning(f, "unicode");
  await r.upload();
  const result = await f.server(r.route + "complete", r.claim);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ retained: true, handoffId: r.id, empty: false });
}, 60000);
