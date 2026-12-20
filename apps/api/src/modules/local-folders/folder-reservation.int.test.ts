import { randomUUID } from "node:crypto";
import { FOLDER_LIMITS, FolderStageGrant } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { type SnapshotStack, snapshotStack } from "./testing-snapshot";
import { leaseFor, registerRoot, stopFor } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await snapshotStack({ workspace: true });
}, 240000);
afterAll(async () => {
  await f?.close();
});
it("binds a completed, addressed Stage once and never publishes the reserved copy through ordinary catalogs", async () => {
  await f.addPayer();
  const intent = await f.authorize();
  const { stage, generation } = await f.dispatch(intent);
  const path = "stages/" + stage.operationId + "/";
  const grant = { generation };
  const proof = {
    kind: "staged",
    generation,
    stageId: stage.operationId,
    baseline: intent.baseline,
    sha256: intent.sha256,
  };
  expect((await f.post(path + "grant", grant)).ok).toBe(false);
  const resp = await f.server(path + "grant", grant);
  expect(resp.status).toBe(200);
  const authorized = FolderStageGrant.parse(await resp.json());
  const stamp = (
    await f.seed.query("select dispatched_at from app.local_folder_leases where preparation_id=$1", [
      generation.preparationId,
    ])
  ).rows[0].dispatched_at;
  const validMs = Date.parse(authorized.deadline) - new Date(stamp).getTime();
  expect(validMs).toBe(FOLDER_LIMITS.claimMs - 2000);
  expect(authorized).toMatchObject({
    generation,
    stageId: stage.operationId,
    sha256: intent.sha256,
    runtime: intent.runtime,
    model: intent.model,
  });
  expect((await f.server(path + "staged", proof)).ok).toBe(false);
  const transfer = await f.stream(true, stage.operationId, generation);
  await eventually(
    async () =>
      !!(
        await f.seed.query("select completed_at from app.local_folder_transfers where id=$1", [
          transfer.claimId,
        ])
      ).rows[0].completed_at,
  );
  expect((await f.post(path + "staged", proof)).status).toBe(404);
  for (const change of [
    { stageId: randomUUID() },
    { generation: { ...generation, generation: 2 } },
    { baseline: "f".repeat(64) },
  ])
    expect((await f.server(path + "staged", { ...proof, ...change })).ok).toBe(false);
  expect((await f.seed.query("select * from app.local_folder_projects")).rows).toHaveLength(0);
  const results = await Promise.all([f.server(path + "staged", proof), f.server(path + "staged", proof)]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const rows = (
    await f.seed.query(
      "select p.id,p.local_id,p.name,p.git,p.created_by,l.phase,l.session_id from app.projects p join app.local_folder_leases l on l.preparation_id=p.folder_preparation_id",
    )
  ).rows;
  expect(rows).toMatchObject([
    {
      local_id: "folder:" + generation.preparationId,
      name: "Private folder",
      created_by: f.ownerId,
      git: false,
      phase: "executing",
    },
  ]);
  const hidden = rows[0].id;
  const sessions = await f.seed.query(
    "select id,created_by,visibility,permission_mode,started_by_agent_id,folder_preparation_id from app.work_sessions where project_id=$1",
    [hidden],
  );
  expect(sessions.rows).toEqual([
    {
      id: rows[0].session_id,
      created_by: f.ownerId,
      visibility: "owner",
      permission_mode: "default",
      started_by_agent_id: null,
      folder_preparation_id: generation.preparationId,
    },
  ]);
  const command = await f.host.command("session.start", rows[0].session_id);
  expect(command.payload.folderGeneration).toEqual({
    ...generation,
    phase: "execution",
    sessionId: rows[0].session_id,
  });
  expect((command.payload.account as { kind?: string }).kind).toBe("proxy");
  expect(command.payload).not.toHaveProperty("browser");
  expect(command.payload).not.toHaveProperty("workspaceMcp");
  const [stored] = (await f.seed.query("select payload from app.device_commands where id=$1", [command.id]))
    .rows;
  expect(stored.payload.account).not.toHaveProperty("token");
  expect(f.host.pending("session.start")).toHaveLength(0);
  const sync = async (localIds: string[]) => {
    f.host.send({
      type: "projects.sync",
      projects: localIds.map((localId) => ({
        localId,
        name: "Visible",
        gitRemote: null,
        defaultBranch: "main",
      })),
    });
    return (await f.host.next((frame) => frame.type === "projects.ack")).projects;
  };
  expect(await sync([rows[0].local_id, "ordinary"])).toMatchObject([{ localId: "ordinary" }]);
  for (const user of [f.owner, f.admin]) {
    const list = (await user.request("GET", "/api/v1/projects")).body!.projects;
    expect(JSON.stringify(list)).not.toContain(hidden);
    expect(JSON.stringify(list)).not.toContain("Private folder");
    const answer = await user.request("POST", "/api/v1/work-sessions", {
      projectId: hidden,
      runtime: "codex",
      permissionMode: "fullAccess",
    });
    expect(answer.status).toBe(404);
  }
  const normal = (await f.owner.request("GET", "/api/v1/projects")).body!.projects as { id: string }[];
  expect(normal).toHaveLength(1);
  const ordinary = await f.owner.request("POST", "/api/v1/work-sessions", {
    projectId: normal[0]!.id,
    runtime: "codex",
  });
  expect(ordinary.status).toBe(200);
  // Positive control on this same device after the capabilities refresh.
  const start = await f.host.command("session.start");
  expect(start.payload.workspaceMcp).toMatchObject({ version: 1 });
  expect(start.payload).not.toHaveProperty("folderGeneration");
  const [standard] = (
    await f.seed.query("select visibility,folder_preparation_id from app.work_sessions where project_id=$1", [
      normal[0]!.id,
    ])
  ).rows;
  expect(standard).toEqual({ visibility: "project", folder_preparation_id: null });
  const counts = (await f.owner.request("GET", "/api/v1/devices")).body!.devices as {
    id: string;
    projectCount: number;
  }[];
  expect(counts.find((d) => d.id === f.service.deviceId)?.projectCount).toBe(1);
  expect(await sync([])).toEqual([]);
  expect(
    (await f.seed.query("select removed_at from app.projects where id=$1", [hidden])).rows[0].removed_at,
  ).toBeNull();
  expect(
    (await f.seed.query("select id from app.work_sessions where project_id=$1", [hidden])).rows,
  ).toHaveLength(1);
  await expect(
    f.seed.query("update app.projects set name='Unrelated' where id=$1", [hidden]),
  ).rejects.toThrow();
}, 90000);

it("fences an unbound Stage when service authority is withdrawn while preparing", async () => {
  const { folderId } = await registerRoot(f);
  await f.addPayer();
  const { generation, stage } = await f.dispatch(await f.authorize(f.selection({ folderId })));
  const capture = f.hub.folderConnection(f.service.deviceId)!;
  f.host.send({
    type: "capabilities",
    catalogs: [],
    fullAccessOptIn: false,
    isolatedServer: true,
    folders: { service: { ...f.serviceOptions.folders.service, version: 2 } },
  });
  await eventually(async () => !capture.current());
  await eventually(async () => (await leaseFor(f, generation)).phase === "closing");
  const closed = await leaseFor(f, generation);
  expect(closed).toMatchObject({ session_id: null, released_at: null, discarded_by: null });
  expect(closed.stop_id).toBeTruthy();
  expect(f.host.pending("folder.command").some((cmd) => cmd.id === closed.stop_id)).toBe(false);
  const recovery = await f.connect({ host: "service", folders: { recovery: 1 } }, f.service.token);
  const stop = await stopFor({ ...f, host: recovery }, generation);
  expect(stop.stopId).toBe(closed.stop_id);
  expect((await f.server("stages/" + stage.operationId + "/grant", { generation })).ok).toBe(false);
  expect((await leaseFor(f, generation)).released_at).toBeNull();
}, 60000);
