import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { type SnapshotStack, snapshotStack } from "../local-folders/testing-snapshot";

let f: SnapshotStack;
beforeAll(async () => {
  f = await snapshotStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
it("does not authorize a staged session with a disappeared proxy payer, never falls back and closes the unbound preparation", async () => {
  const payer = await f.addPayer();
  const intent = await f.authorize();
  const { stage, generation } = await f.dispatch(intent);
  const path = "stages/" + stage.operationId + "/";
  expect((await f.server(path + "grant", { generation })).ok).toBe(true);
  const transfer = await f.stream(true, stage.operationId, generation);
  await eventually(
    async () =>
      !!(
        await f.seed.query("select completed_at from app.local_folder_transfers where id=$1", [
          transfer.claimId,
        ])
      ).rows[0].completed_at,
  );
  await f.seed.query("update app.account_pool_accounts set enabled=false where id=$1", [payer]);
  const proof = {
    kind: "staged",
    generation,
    stageId: stage.operationId,
    baseline: intent.baseline,
    sha256: intent.sha256,
  };
  expect((await f.server(path + "staged", proof)).status).toBe(409);
  const { rows } = await f.seed.query(
    "select phase,session_id,stop_id,released_at from app.local_folder_leases",
  );
  expect(rows).toMatchObject([{ phase: "closing", session_id: null, released_at: null }]);
  expect(rows[0].stop_id).toBeTruthy();
  const stopped = await f.host.command("folder.command");
  expect(stopped.payload).toMatchObject({ generation, action: "stop", stopId: rows[0].stop_id });
  expect(f.host.pending("session.start")).toHaveLength(0);
  expect((await f.seed.query("select * from app.work_sessions")).rows).toHaveLength(0);
  expect((await f.seed.query("select * from app.local_folder_projects")).rows).toHaveLength(0);
  await f.seed.query("update app.account_pool_accounts set enabled=true where id=$1", [payer]);
  expect((await f.server(path + "staged", proof)).ok).toBe(false);
  expect(f.host.pending("session.start")).toHaveLength(0);
}, 90000);
