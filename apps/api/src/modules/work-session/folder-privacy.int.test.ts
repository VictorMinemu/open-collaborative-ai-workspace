import { FolderCleanupGrant } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { dictationTerms } from "../../testing-dictation";
import { grantWorkHost, invite, shareDevice } from "../../testing-workzone";
import { type SnapshotStack, snapshotStack } from "../local-folders/testing-snapshot";
import { ownerClose, proofFor, stopFor, stopPath } from "../local-folders/testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await snapshotStack({ shared: true });
}, 240000);
afterAll(async () => {
  await f?.close();
});

it("keeps the device owner and audited administrator as readers only, without publishing the private project or folder", async () => {
  const grantee = await invite(f.stack, f.admin, "reader@example.test", "Grantee", "developer");
  const outsider = await invite(f.stack, f.admin, "elsewhere@example.test", "Elsewhere", "developer");
  await shareDevice(f.operator.client, f.service.deviceId, grantee.userId);
  const { session, project, generation, execution } = await f.bind();
  const path = `/api/v1/work-sessions/${session}`;
  for (const reader of [grantee.client, outsider.client]) {
    expect((await reader.request("GET", path)).status).toBe(404);
    expect(JSON.stringify((await reader.request("GET", "/api/v1/work-sessions")).body)).not.toContain(
      session,
    );
  }
  for (const viewer of [f.operator.client, f.admin, f.owner]) {
    const detail = await viewer.request("GET", path);
    expect(detail.status).toBe(200);
    const mine = viewer === f.owner;
    expect(detail.body?.session).toMatchObject({
      id: session,
      projectName: "Private folder",
      teamProject: null,
      canArchive: false,
      canRename: mine,
    });
    expect(detail.body?.assign).toMatchObject({ allowed: false });
    expect(detail.body?.viewerCan).not.toContain("work_session.visibility");
    expect(detail.body?.fileAccess).toBeUndefined();
    for (const right of ["files_view", "files_request", "files_share", "files_download"])
      expect(detail.body?.viewerCan).not.toContain(`work_session.${right}`);
    if (!mine) expect(detail.body?.viewerCan).toEqual([]);
    for (const value of [project, generation.preparationId, f.folderId, f.registration.alias, f.deviceId]) {
      expect(JSON.stringify(detail.body)).not.toContain(value);
      expect(JSON.stringify((await viewer.request("GET", "/api/v1/work-sessions")).body)).not.toContain(
        value,
      );
    }
    expect((await viewer.request("PUT", path + "/visibility", { kind: "project" })).status).toBe(403);
    expect((await viewer.request("POST", path + "/assign", {})).status).toBe(403);
    if (!mine) expect((await viewer.request("POST", path + "/archive", {})).status).toBe(403);
    if (!mine)
      expect((await viewer.request("POST", path + "/prompts", { body: "No control" })).status).toBe(403);
  }
  const logs = await f.seed.query("select action,metadata from app.audit_events where resource_id=$1", [
    session,
  ]);
  expect(logs.rows.filter((r) => r.action === "work_session.viewed_as_admin")).toHaveLength(1);
  const stream = await f.seed.query("select payload from app.stream_events where stream_id=$1", [
    `ws:${session}`,
  ]);
  expect(stream.rowCount).toBeGreaterThan(0);
  for (const value of [
    project,
    generation.preparationId,
    f.folderId,
    f.registration.alias,
    f.deviceId,
    "canRename",
    "canArchive",
  ]) {
    expect(JSON.stringify(stream.rows)).not.toContain(value);
  }
  expect(f.host.pending("session.stop")).toHaveLength(0);
  expect(
    (await f.seed.query("select created_by,visibility from app.work_sessions where id=$1", [session])).rows,
  ).toEqual([{ created_by: f.ownerId, visibility: "owner" }]);

  const stored = await f.seed.query("select local_id,removed_at from app.projects where id=$1", [project]);
  expect(stored.rows[0].removed_at).toBeNull();
  const hidden: string = stored.rows[0].local_id;
  const name = "Visible notebooks";
  const checkCatalog = async () => {
    f.host.send({
      type: "projects.sync",
      projects: [hidden, "ordinary"].map((localId) => ({
        localId,
        name,
        gitRemote: null,
        defaultBranch: "main",
      })),
    });
    const reply = await f.host.next((frame) => frame.type === "projects.ack");
    expect(reply.projects).toMatchObject([{ localId: "ordinary" }]);
    const who = { organizationId: f.organizationId, userId: f.operator.userId };
    const terms = await f.core.db.withTenant(who, (tx) => dictationTerms(tx, f.core, who));
    expect(terms).toContain(name);
    expect(terms).not.toContain("Private folder");
    for (const viewer of [f.operator.client, f.owner]) {
      const listed = await viewer.request("GET", "/api/v1/projects");
      expect(listed.status).toBe(200);
      expect(JSON.stringify(listed.body)).toContain(name);
      const counts = await viewer.request("GET", "/api/v1/devices");
      expect(counts.body).toMatchObject({
        devices: expect.arrayContaining([
          expect.objectContaining({ id: f.service.deviceId, projectCount: 1 }),
        ]),
      });
      const denied = await viewer.request("POST", "/api/v1/work-sessions", {
        projectId: project,
        runtime: "codex",
      });
      expect(denied.status).toBe(404);
      const surfaces = JSON.stringify([counts.body, listed.body, denied.body, terms, reply]);
      for (const marker of [project, hidden, generation.preparationId, f.registration.alias])
        expect(surfaces).not.toContain(marker);
    }
    return (reply.projects as { projectId: string }[])[0]!.projectId;
  };
  const visible = await checkCatalog();
  expect((await ownerClose(f, execution, "discard")).status).toBe(200);
  const stop = await stopFor(f, execution);
  const proof = await proofFor(f, execution, stop.stopId);
  expect((await f.server(stopPath(stop.stopId) + "stopped", proof)).status).toBe(200);
  const cleanup = await f.host.next(
    (row) => row.kind === "folder.command" && (row.payload as { action?: string }).action === "cleanup",
  );
  const route = "cleanup/" + cleanup.id + "/";
  const grant = FolderCleanupGrant.parse(
    await (await f.server(route + "grant", { generation: execution })).json(),
  );
  expect((await f.server(route + "cleaned", grant)).status).toBe(200);
  const tombstone = await f.seed.query("select removed_at from app.projects where id=$1", [project]);
  expect(tombstone.rows[0].removed_at).not.toBeNull();
  expect(await checkCatalog()).toBe(visible);
  // Only the ordinary project on this shared host may launch without another review.
  await grantWorkHost(f.stack, f.operator.client, {
    deviceId: f.service.deviceId,
    projectId: visible,
    runtime: "codex",
    maxMode: "default",
  });
  const create = await f.owner.request("POST", "/api/v1/work-sessions", {
    projectId: visible,
    runtime: "codex",
  });
  expect(create.status).toBe(200);
  const ordinary = await f.host.command("session.start");
  expect(ordinary.payload.folderGeneration).toBeUndefined();
  f.host.ack(ordinary.id, false, "normal command unavailable");
  const failed = await eventually(
    async () =>
      (
        await f.seed.query("select error from app.device_commands where id=$1 and status='failed'", [
          ordinary.id,
        ])
      ).rows[0],
  );
  expect(failed.error).toBe("normal command unavailable");
}, 110000);
