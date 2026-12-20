import { FolderCleanupGrant, FolderCommand, type FolderGeneration, FOLDER_LIMITS as L } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { handoffFor, returning, returnStack } from "./testing-result";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor, ownerClose, proofFor, registerRoot, signStopped, stopFor, stopPath } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await returnStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});

async function released(g: FolderGeneration, disposition: "pending" | "discarded" | "empty") {
  const lease = await leaseFor(f, g);
  expect(lease).toMatchObject({
    phase: "released",
    disposition,
    origin_released_at: null,
    release_id: expect.any(String),
    released_at: expect.any(Date),
    stopped_at: expect.any(Date),
  });
  const origin = await f.origin.next((row) => row.kind === "folder.command" && row.id === lease.release_id);
  const release = FolderCommand.parse(origin.payload);
  expect(release).toEqual({ generation: g, operationId: lease.release_id, action: "release" });
  const cleanup = FolderCommand.parse(
    (
      await f.host.next(
        (row) =>
          row.kind === "folder.command" &&
          (row.payload as { action?: string }).action === "cleanup" &&
          (row.payload as { generation?: FolderGeneration }).generation?.preparationId === g.preparationId,
      )
    ).payload,
  );
  expect(cleanup).toMatchObject({ generation: g, action: "cleanup" });
  const route = "snapshots/" + release.operationId + "/";
  expect((await f.post(route + "release", { generation: { ...g, generation: g.generation + 1 } })).ok).toBe(
    false,
  );
  expect((await f.server(route + "released", { generation: g })).ok).toBe(false);
  const authority = await f.post(route + "release", { generation: g });
  expect(authority.status).toBe(200);
  expect(await authority.json()).toEqual({
    generation: g,
    releaseId: lease.release_id,
    revision: lease.revision,
    baseline: lease.baseline,
    requiresFreeze: true,
  });
  return { route, release, cleanup, lease };
}
it.each(["return first", "stop first", "race"])(
  "requires the independent durable facts and releases once (%s)",
  async (order) => {
    const r = await returning(f, order === "race" ? "empty" : "changes"),
      { g, proof, stop, route, claim } = r;
    const target = stopPath(stop.stopId) + "stopped",
      close = () => f.server(target, proof),
      retain = () => f.server(route + "complete", claim);
    await r.upload();
    const next = await f.authorize(f.selection({ folderId: g.folderId }));
    const acquire = () => f.post("snapshots/start", next);
    f.host.ack(stop.stopId);
    f.host.ack(r.id);
    expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", released_at: null });
    if (order === "return first") {
      expect((await retain()).status).toBe(200);
      expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", handoff_id: r.id, released_at: null });
      expect((await acquire()).status).toBe(409);
    } else if (order === "stop first") {
      expect((await close()).status).toBe(200);
      expect(await leaseFor(f, g)).toMatchObject({ phase: "stopped", handoff_id: null, released_at: null });
      expect((await acquire()).status).toBe(409);
    }
    const [a, b, c] = await Promise.all([close(), retain(), acquire()]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 409]);
    const confirmation = await released(g, order === "race" ? "empty" : "pending");
    expect((await acquire()).status).toBe(409);
    if (order !== "race") {
      const answer = await f.owner.request("GET", "/api/v1/local-folders/sessions");
      const entry = (
        answer.body as { sessions: { preparationId: string; expiresAt: string; resultId: string }[] }
      ).sessions.find((i) => i.preparationId === g.preparationId);
      expect(entry?.resultId).toEqual(expect.any(String));
      expect(Date.parse(entry?.expiresAt ?? "") - confirmation.lease.released_at.getTime()).toBe(
        L.retentionMs,
      );
    } else
      expect(
        (await f.post("transfers/" + confirmation.release.operationId + "/prepare", { generation: g })).ok,
      ).toBe(false);
    f.origin.ack(confirmation.release.operationId);
    expect((await acquire()).status).toBe(409);
    expect((await f.post(confirmation.route + "released", { generation: g })).status).toBe(200);
    const newer = await f.reserve(next);
    expect(newer.generation.generation).toBe(g.generation + 1);
    expect((await close()).status).toBe(200);
    expect((await retain()).status).toBe(200);
    expect((await f.post(confirmation.route + "released", { generation: g })).status).toBe(200);
    expect((await f.post(confirmation.route + "release", { generation: newer.generation })).ok).toBe(false);
    expect(await leaseFor(f, newer.generation)).toMatchObject({
      phase: "preparing",
      release_id: null,
      origin_released_at: null,
    });
    expect(await leaseFor(f, g)).toMatchObject({ release_id: confirmation.release.operationId });
    const counts = await f.seed.query(
      "select kind,count(*)::int n from app.local_folder_receipts where preparation_id=$1 and kind in ('stopped','handoff','released') group by kind order by kind",
      [g.preparationId],
    );
    expect(counts.rows).toEqual([
      { kind: "handoff", n: 1 },
      { kind: "released", n: 1 },
      { kind: "stopped", n: 1 },
    ]);
    expect((await ownerClose(f, newer.generation, "discard")).status).toBe(200);
  },
  90000,
);
it.each(["partial", "absent"] as const)(
  "keeps an unbound %s generation fenced until proof and disposition",
  async (state) => {
    const { folderId } = await registerRoot(f);
    const intent = await f.authorize(f.selection({ folderId }));
    const { generation: g, stage } = await f.dispatch(intent);
    expect((await ownerClose(f, g)).status).toBe(200);
    const stop = await stopFor(f, g),
      proof = await proofFor(f, g, stop.stopId, state);
    const cmd = await handoffFor(f, g),
      claim = { handoffId: cmd.operationId, stop: proof, content: null };
    const receipt = () => f.server("handoffs/" + cmd.operationId + "/complete", claim);
    expect((await receipt()).ok).toBe(state === "absent");
    expect((await ownerClose(f, { ...g, generation: 2 }, "discard")).status).toBe(404);
    expect((await ownerClose(f, g, "discard", f.operator.client)).status).toBe(404);
    if (state === "partial") expect((await ownerClose(f, g, "discard")).status).toBe(200);
    expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", session_id: null, released_at: null });
    expect((await f.server(stopPath(stop.stopId) + "stopped", proof)).status).toBe(200);
    const { release } = await released(g, state === "absent" ? "empty" : "discarded");
    expect((await f.server("stages/" + stage.operationId + "/grant", { generation: g })).ok).toBe(false);
    expect(
      (
        await f.server("stages/" + stage.operationId + "/staged", {
          kind: "staged",
          generation: g,
          stageId: stage.operationId,
          baseline: intent.baseline,
          sha256: intent.sha256,
        })
      ).ok,
    ).toBe(false);
    expect((await ownerClose(f, g, state === "absent" ? "return" : "discard")).status).toBe(200);
    expect(await leaseFor(f, g)).toMatchObject({ session_id: null, release_id: release.operationId });
  },
  60000,
);
it("does not join a different proof to a retained return or leave the owner unable to discard it", async () => {
  const r = await returning(f);
  await r.upload();
  expect((await f.server(r.route + "complete", r.claim)).status).toBe(200);
  const target = stopPath(r.stop.stopId) + "stopped";
  const other = signStopped(r.proof.evidence.closure);
  expect((await f.server(target, other)).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ phase: "stopped", released_at: null });
  expect((await f.server(target, r.proof)).ok).toBe(false);
  expect((await ownerClose(f, r.g, "discard")).status).toBe(200);
  await released(r.g, "discarded");
  expect((await f.server(r.route + "complete", r.claim)).ok).toBe(false);
}, 60000);

it("reconciles both endpoints on fresh links even after transport acks, then retires only the exact command", async () => {
  const { g, claim, proof, stop, route, upload, id } = await returning(f);
  await upload();
  expect((await f.server(route + "complete", claim)).status).toBe(200);
  expect((await f.server(stopPath(stop.stopId) + "stopped", proof)).status).toBe(200);
  const { release, cleanup, route: releasePath } = await released(g, "pending");
  const clean = "cleanup/" + cleanup.operationId + "/";
  expect((await f.post(clean + "grant", { generation: g })).ok).toBe(false);
  expect((await f.server(clean + "grant", { generation: { ...g, sessionId: g.preparationId } })).ok).toBe(
    false,
  );
  const ticket = await f.server(clean + "grant", { generation: g });
  expect(ticket.status).toBe(200);
  const grant = FolderCleanupGrant.parse(await ticket.json());
  expect(grant).toMatchObject({
    cleanupId: cleanup.operationId,
    generation: g,
    releaseId: release.operationId,
    stopId: stop.stopId,
    authorization: { kind: "handoff", handoffId: id },
  });
  f.origin.ack(release.operationId);
  f.host.ack(cleanup.operationId, false, "offline");
  await f.host.close();
  await f.origin.close();
  const recovering = await f.connect({ host: "service", folders: { recovery: 1 } }, f.service.token);
  const source = await f.connect();
  expect(
    (await recovering.next((r) => r.kind === "folder.command" && r.id === cleanup.operationId)).payload,
  ).toEqual(cleanup);
  expect(
    (await source.next((r) => r.kind === "folder.command" && r.id === release.operationId)).payload,
  ).toEqual(release);
  expect(await leaseFor(f, g)).toMatchObject({ origin_released_at: null });
  expect((await f.server(clean + "cleaned", { ...grant, stopDigest: "0".repeat(64) })).ok).toBe(false);
  expect((await f.server(clean + "cleaned", grant)).status).toBe(200);
  expect((await f.server(clean + "cleaned", grant)).status).toBe(200);
  expect((await f.post(releasePath + "released", { generation: g })).status).toBe(200);
  const acks = await f.seed.query("select id,status from app.device_commands where id=any($1::uuid[])", [
    [release.operationId, cleanup.operationId, id, stop.stopId],
  ]);
  expect(acks.rows).toHaveLength(4);
  expect(acks.rows.every((x) => x.status === "acked")).toBe(true);
  const proofRows = await f.seed.query(
    "select operation_id from app.local_folder_receipts where preparation_id=$1 and kind='cleanup'",
    [g.preparationId],
  );
  expect(proofRows.rows).toEqual([{ operation_id: cleanup.operationId }]);
  expect(await leaseFor(f, g)).toMatchObject({
    origin_released_at: expect.any(Date),
    disposition: "pending",
  });
}, 90000);
