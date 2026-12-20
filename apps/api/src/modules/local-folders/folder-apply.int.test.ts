import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderApplyPermit,
  FolderCommand,
  FolderResultGrant,
  FolderSyncList,
  FolderTransferStatus,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { returnStack } from "./testing-result";
import { pendingList, pendingReturn } from "./testing-retention";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await returnStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
async function returning(withBot = false) {
  const r = await pendingReturn(f, true, withBot);
  const grant = FolderResultGrant.parse(await (await r.grant()).json());
  const intent = {
    ...r.ref,
    resultId: r.resultId,
    digest: "c".repeat(64),
    selectionId: randomUUID(),
    itemIds: grant.items.map((i) => i.itemId),
  };
  const receipt = {
    resultId: r.resultId,
    selectionId: intent.selectionId,
    generation: r.ref.generation,
    items: intent.itemIds.map((itemId) => ({ itemId, outcome: "applied" })),
  };
  const done = { ...r.ref, digest: intent.digest, receipt };
  return { ...r, intent, done, start: r.local + "apply", end: r.local + "applied" };
}
it("binds application to a single selection and blocks a competing writer or discard until an exact receipt arrives", async () => {
  const r = await returning();
  const { intent, done } = r;
  expect((await f.server(r.start, intent)).ok).toBe(false);
  for (const invalid of [
    { ...intent, itemIds: [randomUUID()] },
    { ...intent, itemIds: [...intent.itemIds, ...intent.itemIds] },
    { ...intent, originDeviceId: randomUUID() },
    { ...intent, generation: 9 },
    { ...intent, resultId: randomUUID() },
    { ...intent, path: "not-synced" },
  ])
    expect((await f.post(r.start, invalid)).ok).toBe(false);
  expect((await f.post(r.end, done)).ok).toBe(false);
  const permit = FolderApplyPermit.parse(await (await f.post(r.start, intent)).json());
  expect(permit).toMatchObject(intent);
  expect(Date.parse(permit.expiresAt)).toBeLessThanOrEqual(Date.now() + L.confirmationMs);
  expect(await (await f.post(r.start, intent)).json()).toEqual(permit);
  for (const bad of [
    { ...intent, digest: "a".repeat(64) },
    { ...intent, selectionId: randomUUID() },
  ])
    expect((await f.post(r.start, bad)).ok).toBe(false);
  expect((await r.discard()).status).toBe(404);
  const next = await f.authorize(f.selection({ folderId: r.g.folderId }));
  expect((await f.post("snapshots/start", next)).status).toBe(409);
  for (const bad of [
    { ...done, digest: "a".repeat(64) },
    { ...done, receipt: { ...done.receipt, selectionId: randomUUID() } },
    { ...done, receipt: { ...done.receipt, items: [] } },
    { ...done, receipt: { ...done.receipt, items: [{ itemId: randomUUID(), outcome: "applied" }] } },
    { ...done, receipt: { ...done.receipt, items: [{ ...done.receipt.items[0], path: "never" }] } },
  ])
    expect((await f.post(r.end, bad)).ok).toBe(false);
  expect((await f.server(r.end, done)).ok).toBe(false);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "pending" });
  for (let i = 0; i < 2; i++) expect((await f.post(r.end, done)).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "applied" });
  expect((await pendingList(f)).body).toEqual({ results: [] });
  expect((await f.post(r.start, intent)).ok).toBe(false);
  expect(
    (
      await f.post(r.end, {
        ...done,
        receipt: { ...done.receipt, items: [{ ...done.receipt.items[0], outcome: "kept" }] },
      })
    ).ok,
  ).toBe(false);
  expect((await r.grant()).ok).toBe(false);
  const ledger = (
    await f.seed.query(
      "select outcomes from app.local_folder_receipts where preparation_id=$1 and kind='applied'",
      [r.g.preparationId],
    )
  ).rows;
  expect(ledger).toHaveLength(2);
  expect(ledger).toContainEqual({ outcomes: { kind: "outcome", receipt: done.receipt } });
  expect(JSON.stringify(ledger)).not.toMatch(/"path"|"bytes"|"text"|"mode"|"change"/);
  expect((await f.post("snapshots/start", next)).status).toBe(200);
}, 90000);
it("accepts a partial receipt exactly once and requires fresh consent for another selection", async () => {
  const r = await returning();
  const { intent, done } = r;
  expect((await f.post(r.start, intent)).status).toBe(200);
  const partial = {
    ...done,
    receipt: { ...done.receipt, items: [{ ...done.receipt.items[0], outcome: "conflict" }] },
  };
  expect((await f.post(r.end, partial)).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "pending" });
  expect((await f.post(r.start, intent)).ok).toBe(false);
  expect((await f.post(r.end, done)).ok).toBe(false);
  const selectionId = randomUUID(),
    digest = "d".repeat(64);
  expect((await f.post(r.start, { ...intent, selectionId, digest })).status).toBe(200);
  expect(
    (
      await f.post(r.end, {
        ...done,
        digest,
        receipt: { ...done.receipt, selectionId, items: [{ ...done.receipt.items[0], outcome: "kept" }] },
      })
    ).status,
  ).toBe(200);
  expect((await f.post(r.end, partial)).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "applied" });
}, 60000);
it("settles an old acknowledgment after expiry without reopening the review or changing its later generation", async () => {
  const r = await returning();
  const { intent, done } = r;
  expect((await f.post(r.start, intent)).status).toBe(200);
  await f.seed.query("update app.local_folder_results set expires_at=now() where id=$1", [r.resultId]);
  expect((await f.post(r.start, intent)).ok).toBe(false);
  expect((await f.post(r.end, done)).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "expired" });
  const newer = await f.reserve(await f.authorize(f.selection({ folderId: r.g.folderId })));
  expect((await f.post(r.end, done)).status).toBe(200);
  expect(await leaseFor(f, newer.generation)).toMatchObject({
    disposition: "waiting",
    phase: "preparing",
    released_at: null,
  });
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "expired" });
}, 60000);

it("requires current device confirmation after bot-only withdrawal and rejects a stale download, selection and receipt", async () => {
  const r = await returning(true);
  const path = "/api/v1/local-folders/" + r.g.folderId;
  const transfer = "transfers/" + r.releaseId;
  const prepare = (reviewRevision?: number) =>
    f.post(transfer + "/prepare", { generation: r.g, ...(reviewRevision ? { reviewRevision } : {}) });
  const download = (proof: unknown, claimId: string) =>
    fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders/" + transfer, {
      headers: {
        ...f.headers(false),
        "x-ocw-folder-claim": claimId,
        "x-ocw-folder-digest": sha256Hex(canonicalJson(proof)),
      },
    });
  const old = FolderTransferStatus.parse(await (await prepare()).json()).transfer;
  expect(
    (await f.owner.request("PATCH", path, { revision: 1, agentId: f.agentId, rights: null })).status,
  ).toBe(200);
  expect((await r.grant()).ok).toBe(false);
  expect((await prepare(2)).ok).toBe(false);
  expect((await f.post(r.start, r.intent)).ok).toBe(false);
  const notice = () =>
    f.origin.pending("folder.command").find((q) => {
      const message = FolderCommand.safeParse(q.payload);
      return message.success && message.data.action === "consent" && message.data.folderId === r.g.folderId;
    });
  await expect.poll(() => !!notice(), { timeout: 8000 }).toBe(true);
  const notification = notice()!;
  const payload = FolderCommand.parse(notification.payload);
  expect(payload).toEqual({
    action: "consent",
    folderId: r.g.folderId,
    revision: 2,
    operationId: notification.id,
  });
  f.origin.ack(payload.operationId);
  const response = await fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders", {
    headers: f.headers(false),
  });
  const sync = FolderSyncList.parse(await response.json()).folders.find(
    (row) => row.folderId === r.g.folderId,
  )!;
  const { revokedAt, ...confirmation } = sync;
  expect(revokedAt).toBeNull();
  expect(confirmation).toMatchObject({ grants: [], revision: 2 });
  expect((await f.post("consent", confirmation)).status).toBe(200);
  const fresh = await r.grant();
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toMatchObject({ generation: r.g, revision: 1, reviewRevision: 2 });
  expect((await prepare()).ok).toBe(false);
  expect((await prepare(3)).ok).toBe(false);
  expect((await download(old, old.claimId)).ok).toBe(false);
  const current = FolderTransferStatus.parse(await (await prepare(2)).json()).transfer;
  expect(current).toMatchObject({ revision: 1, reviewRevision: 2, objectId: old.objectId });
  const bytes = await download(current, current.claimId);
  expect(bytes.status).toBe(200);
  expect(Buffer.from(await bytes.arrayBuffer()).equals(r.saved.data)).toBe(true);
  expect((await f.post(r.start, r.intent)).ok).toBe(false);
  expect((await f.post(r.start, { ...r.intent, reviewRevision: 3 })).ok).toBe(false);
  const request = { ...r.intent, reviewRevision: 2 };
  expect((await f.post(r.start, request)).status).toBe(200);
  expect((await f.post(r.end, r.done)).ok).toBe(false);
  expect((await f.post(r.end, { ...r.done, reviewRevision: 2 })).status).toBe(200);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "applied" });
}, 90000);
