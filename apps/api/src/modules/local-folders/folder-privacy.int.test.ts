import { randomUUID } from "node:crypto";
import { FolderCallClaim, FolderResultGrant } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { folderPrivacy, type PrivacyStack, privateTestStack } from "./folder-fixture";

let f: PrivacyStack;
const x = folderPrivacy();
const base = "/api/v1/local-folders";
beforeAll(async () => {
  f = await privateTestStack(x);
}, 240000);
afterAll(async () => {
  await f?.close();
});

it("returns private owner content to a named turn once and rejects unsafe acknowledgments without reflecting them", async () => {
  const { origin, post, owner, registration, seed } = f;
  const roots = await owner.request("GET", base);
  expect(roots.status).toBe(200);
  expect(roots.body).toMatchObject({
    folders: expect.arrayContaining([
      expect.objectContaining({ folderId: registration.folderId, alias: x.alias }),
    ]),
  });
  expect((await f.cell({ op: "list" })).body).toMatchObject({
    kind: "roots",
    folders: [{ folderId: registration.folderId, alias: x.alias }],
  });
  const missing = await f.cell({ op: "read", folderId: randomUUID(), path: x.path });
  expect(missing.body).toEqual({ kind: "refused", code: "denied" });
  const read = () => f.cell({ op: "read", folderId: registration.folderId, path: x.path });
  const result = read();
  const directed = await origin.command("folder.command");
  expect(directed.payload).toMatchObject({ action: "read", folderId: registration.folderId });
  f.privateEnvelopes("directed command", directed);
  const route = "operations/" + directed.id + "/";
  const linkId = f.hub.folderConnection(f.deviceId)!.id;
  const claim = FolderCallClaim.parse(await (await post(route + "claim", { linkId })).json());
  expect(claim.call).toMatchObject({ path: x.path });
  const permit = { actionHash: claim.actionHash, nonce: claim.nonce, revision: claim.revision };
  for (const hostile of x.hostile) {
    const response = await post(route + "result", {
      linkId,
      permit,
      result: { kind: "read", path: x.path, text: hostile, sha256: f.hash(hostile) },
    });
    expect(response.ok).toBe(false);
    f.privateEnvelopes("refused bytes", await response.text());
  }
  const answer = { kind: "read", path: x.path, text: x.content, sha256: f.hash(x.content) };
  expect((await post(route + "result", { linkId, permit, result: answer })).status).toBe(200);
  expect((await result).body).toEqual(answer);
  origin.ack(directed.id, false, x.hostile.join(" "));
  const command = await f.eventually(
    async () =>
      (
        await seed.query(
          "select status,error,payload from app.device_commands where id=$1 and acked_at is not null",
          [directed.id],
        )
      ).rows[0],
  );
  expect(command).toMatchObject({ status: "failed", error: "folder_unavailable" });
  f.privateEnvelopes("recorded failure", command);
  const operation = await seed.query("select body,result from app.local_folder_operations where id=$1", [
    directed.id,
  ]);
  expect(operation.rowCount).toBe(1);
  f.privateEnvelopes("consumed operation", operation.rows);
  for (const hostile of x.hostile) {
    const invalid = await post("consent", {
      ...registration,
      nonce: randomUUID(),
      folderId: randomUUID(),
      alias: hostile,
    });
    expect(invalid.ok).toBe(false);
    f.privateEnvelopes("invalid consent", await invalid.text());
  }
}, 90000);

it("isolates aliases, grants, reservations, returned bytes and receipts across real tenants and service roles", async () => {
  const { pendingList, pendingReturn } = await import("./testing-retention");
  const r = await pendingReturn(f);
  const positive = await pendingList(f);
  expect(positive.body).toMatchObject({ results: [{ resultId: r.resultId, remaining: 1 }] });
  const grant = FolderResultGrant.parse(await (await r.grant()).json());
  expect(grant.generation).toEqual(r.g);
  const apply = {
    ...r.ref,
    resultId: r.resultId,
    selectionId: randomUUID(),
    itemIds: grant.items.map((i) => i.itemId),
    digest: f.hash(x.content),
  };
  const receipt = {
    ...r.ref,
    digest: apply.digest,
    receipt: {
      resultId: r.resultId,
      generation: r.ref.generation,
      selectionId: apply.selectionId,
      items: apply.itemIds.map((itemId) => ({ itemId, outcome: "kept" })),
    },
  };
  const request = { agentId: f.agentId, revision: 1, rights: ["list"] };
  const denied = [f.peer, f.other, f.admin, f.operator.client];
  for (const person of denied) {
    const refuses = [
      await person.request("GET", base),
      await person.request("GET", base + "/sessions"),
      await pendingList(f, person),
      await person.request("GET", base + "/desktop/" + f.deviceId),
      await person.request("PATCH", base + "/" + f.folderId, request),
      await r.discard(person),
      await person.request("POST", base + "/sessions/" + r.ref.preparationId + "/close", {
        generation: r.ref.generation,
        sessionId: r.g.sessionId,
        action: "discard",
      }),
    ];
    for (const [i, response] of refuses.entries()) {
      if (i < 3) expect(response.status).toBe(200);
      else expect([403, 404]).toContain(response.status);
      expect(JSON.stringify(response.body)).not.toContain(r.resultId);
      expect(JSON.stringify(response.body)).not.toContain(r.g.preparationId);
      expect(JSON.stringify(response.body)).not.toContain(f.folderId);
      f.privateEnvelopes("wrong member", response);
    }
  }
  const deniedDeviceCalls = [
    ["snapshots/start", r.binding.intent],
    [r.local + "grant", r.ref],
    [r.local + "apply", apply],
    [r.local + "applied", receipt],
    ["transfers/" + r.releaseId + "/prepare", { generation: r.g }],
  ] as const;
  for (const [route, request] of deniedDeviceCalls) {
    for (const response of [await f.server(route, request), await f.otherDevice(route, request)]) {
      expect(response.ok).toBe(false);
      const deniedBody = await response.text();
      expect(deniedBody).not.toContain(grant.content.sha256);
      f.privateEnvelopes("wrong device", deniedBody);
    }
  }
  expect((await f.post(r.local + "apply", apply)).status).toBe(200);
  expect((await f.post(r.local + "applied", receipt)).status).toBe(200);
  expect((await pendingList(f)).body).toEqual({ results: [] });
  expect((await f.owner.request("PATCH", base + "/" + f.folderId, request)).status).toBe(200);
  expect((await f.cell({ op: "list" })).body).toEqual({ kind: "roots", folders: [] });
  expect((await f.cell({ op: "read", folderId: f.folderId, path: x.path })).body).toMatchObject({
    kind: "refused",
  });
  expect((await f.admin.request("POST", "/api/v1/members/" + f.ownerId + "/deactivate", {})).status).toBe(
    200,
  );
  for (const route of [base, base + "/sessions", base + "/results?originDeviceId=" + f.deviceId]) {
    const former = await f.owner.request("GET", route);
    expect([401, 403]).toContain(former.status);
    f.privateEnvelopes("former member", former);
  }
  await f.verifyTraces();
}, 120000);
