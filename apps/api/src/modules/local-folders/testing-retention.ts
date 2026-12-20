import { expect } from "vitest";
import { returning } from "./testing-result";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor, stopPath } from "./testing-stop";

export async function pendingReturn(f: SnapshotStack, release = true, withBot = false) {
  const r = await returning(f, "changes", withBot);
  await r.upload();
  expect((await f.server(stopPath(r.stop.stopId) + "stopped", r.proof)).status).toBe(200);
  expect((await f.server(r.route + "complete", r.claim)).status).toBe(200);
  const lease = await leaseFor(f, r.g);
  expect(lease).toMatchObject({ phase: "released", disposition: "pending" });
  const result = (
    await f.seed.query("select * from app.local_folder_results where preparation_id=$1", [r.g.preparationId])
  ).rows[0];
  const resultId: string = result.id,
    releaseId: string = lease.release_id;
  const ref = {
    preparationId: r.g.preparationId,
    generation: r.g.generation,
    originDeviceId: r.g.originDeviceId,
  };
  const local = "results/" + resultId + "/",
    user = "/api/v1/local-folders/results/" + resultId + "/";
  const acknowledge = () => f.post("snapshots/" + releaseId + "/released", { generation: r.g });
  if (release) expect((await acknowledge()).status).toBe(200);
  const discard = (person = f.owner) => person.request("POST", user + "discard", { ...ref, confirm: true });
  const grant = () => f.post(local + "grant", ref);
  return { ...r, ref, result, resultId, releaseId, lease, local, user, acknowledge, discard, grant };
}
export const pendingList = (f: SnapshotStack, person = f.owner, deviceId: string = f.deviceId) =>
  person.request("GET", "/api/v1/local-folders/results?originDeviceId=" + deviceId);
export const generationJob = (f: SnapshotStack, preparationId: string) => ({
  organizationId: f.tenant.organizationId,
  ownerId: f.ownerId,
  preparationId,
});
