import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderForgetGrant,
  FolderStopProof,
  FolderTransferStatus,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { eventually } from "../../testing-device";
import { followupId } from "./proof";
import { superviseLease } from "./supervision";
import { returnStack } from "./testing-result";
import { generationJob, pendingList, pendingReturn } from "./testing-retention";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await returnStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});

it("bounds a pending review to its owner and original device even when the release or a download reply is lost", async () => {
  const r = await pendingReturn(f, false);
  const response = await pendingList(f);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    results: [
      {
        ...r.ref,
        folderId: r.g.folderId,
        resultId: r.resultId,
        remaining: 1,
        disposition: "pending",
        expiresAt: r.result.expires_at.toISOString(),
      },
    ],
  });
  expect(r.result.expires_at.getTime() - r.lease.released_at.getTime()).toBe(L.retentionMs);
  for (const other of [f.operator.client, f.admin]) {
    expect((await pendingList(f, other)).body).toEqual({ results: [] });
    expect((await r.discard(other)).status).toBe(404);
  }
  expect((await pendingList(f, f.owner, randomUUID())).body).toEqual({ results: [] });
  expect((await f.server(r.local + "grant", r.ref)).status).toBe(404);
  expect((await r.grant()).ok).toBe(false);
  const transfer = "transfers/" + r.releaseId + "/prepare";
  expect((await f.post(transfer, { generation: r.g })).ok).toBe(false);
  expect((await r.acknowledge()).status).toBe(200);
  for (const bad of [
    { ...r.ref, originDeviceId: randomUUID() },
    { ...r.ref, generation: r.ref.generation + 1 },
    { ...r.ref, preparationId: randomUUID() },
  ]) {
    expect((await f.post(r.local + "grant", bad)).ok).toBe(false);
    expect((await f.owner.request("POST", r.user + "discard", { ...bad, confirm: true })).status).toBe(404);
  }
  const local = await r.grant();
  expect(local.status).toBe(200);
  expect(await local.json()).toMatchObject({
    resultId: r.resultId,
    generation: r.g,
    releaseId: r.releaseId,
    baseline: FolderStopProof.parse(r.claim.stop).evidence.closure.baseline,
    content: r.claim.content,
    revision: 1,
    expiresAt: r.result.expires_at.toISOString(),
    items: [{ itemId: expect.any(String), outcome: "pending" }],
  });
  const first = await f.stream(false, r.releaseId, r.g, undefined, r.saved.data);
  await eventually(
    async () =>
      !!(
        await f.seed.query("select completed_at from app.local_folder_transfers where id=$1", [first.claimId])
      ).rows[0]?.completed_at,
  );
  const replay = FolderTransferStatus.parse(
    await (await f.post(transfer, { generation: r.g, previous: first.claimId })).json(),
  );
  expect(replay.state).toBe("ready");
  expect(replay.transfer.claimId).not.toBe(first.claimId);
  expect(replay.transfer.objectId).toEqual(first.objectId);
  expect((await f.owner.request("POST", r.user + "discard", r.ref)).status).toBe(400);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "pending" });
  expect((await r.discard()).status).toBe(200);
  expect((await r.discard()).status).toBe(200);
  expect((await r.grant()).ok).toBe(false);
  expect((await pendingList(f)).body).toEqual({ results: [] });
  expect((await f.post(transfer, { generation: r.g })).ok).toBe(false);
  const res = await fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders/transfers/" + r.releaseId, {
    headers: {
      ...f.headers(false),
      "x-ocw-folder-claim": replay.transfer.claimId,
      "x-ocw-folder-digest": sha256Hex(canonicalJson(replay.transfer)),
    },
  });
  expect(res.ok).toBe(false);
  expect(await leaseFor(f, r.g)).toMatchObject({
    phase: "released",
    disposition: "discarded",
    discarded_by: f.ownerId,
  });
}, 90000);
it("closes access at the exact deadline including a previously acquired grant, even before the next sweep", async () => {
  const r = await pendingReturn(f);
  expect((await r.grant()).status).toBe(200);
  const claim = "transfers/" + r.releaseId + "/prepare";
  expect((await f.post(claim, { generation: r.g })).status).toBe(200);
  await f.seed.query("update app.local_folder_results set expires_at=now() where id=$1", [r.resultId]);
  expect((await r.grant()).ok).toBe(false);
  expect((await f.post(claim, { generation: r.g })).ok).toBe(false);
  expect((await pendingList(f)).body).toEqual({ results: [] });
  const sessions = await f.owner.request("GET", "/api/v1/local-folders/sessions");
  expect(sessions.body).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ preparationId: r.g.preparationId, resultId: null, disposition: "expired" }),
    ]),
  });
  expect((await r.discard()).status).toBe(404);
}, 60000);
it("retains the first result during a later writer and denies its old download operation while that writer is active", async () => {
  const r = await pendingReturn(f);
  const newer = await f.reserve(await f.authorize(f.selection({ folderId: r.g.folderId })));
  expect((await r.grant()).ok).toBe(false);
  expect((await f.post("transfers/" + r.releaseId + "/prepare", { generation: r.g })).ok).toBe(false);
  expect((await pendingList(f)).body).toMatchObject({ results: [{ resultId: r.resultId, remaining: 1 }] });
  expect(await leaseFor(f, newer.generation)).toMatchObject({ phase: "preparing", released_at: null });
  expect((await r.discard()).status).toBe(200);
  expect(await leaseFor(f, newer.generation)).toMatchObject({ phase: "preparing", released_at: null });
}, 60000);

it("replays lost device cleanup delivery until a matching private-images receipt, even on a delayed release", async () => {
  const r = await pendingReturn(f, false);
  const key = generationJob(f, r.g.preparationId),
    forgetId = followupId(r.releaseId, "forget");
  const path = "forget/" + forgetId + "/",
    body = { generation: r.g };
  const command = async () =>
    (await f.seed.query("select status from app.device_commands where id=$1", [forgetId])).rows[0];
  expect((await r.discard()).status).toBe(200);
  expect(await command()).toBeUndefined();
  expect((await r.acknowledge()).status).toBe(200);
  expect((await f.server(path + "grant", body)).ok).toBe(false);
  const grant = await f.post(path + "grant", body);
  expect(grant.status).toBe(200);
  const receipt = FolderForgetGrant.parse(await grant.json());
  expect(receipt).toMatchObject({
    forgetId,
    generation: r.g,
    resultSha256: r.saved.content.sha256,
    disposition: "discarded",
  });
  expect((await f.post(path + "forgotten", { ...receipt, resultSha256: null })).ok).toBe(false);
  await f.seed.query("update app.device_commands set status='failed',acked_at=now() where id=$1", [forgetId]);
  await superviseLease(f.core.localFolders!, key);
  expect(["sent", "pending"]).toContain((await command()).status);
  for (let i = 0; i < 2; i++) expect((await f.post(path + "forgotten", receipt)).status).toBe(200);
  await superviseLease(f.core.localFolders!, key);
  expect((await command()).status).toBe("acked");
  expect(
    (await f.seed.query("select id from app.local_folder_receipts where operation_id=$1", [forgetId])).rows,
  ).toHaveLength(1);
}, 60000);
