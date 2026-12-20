import { randomUUID } from "node:crypto";
import { SharedFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  savedApi,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("resolves one approved projection without exposing an owner coordinate or lending the owner's rights", async () => {
  const f = get();
  const file = await makeNote(f.sam, "Plan.txt", "Restricted/Private/");
  const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }, "editor"));
  const received = await ok(f.alex.request("GET", incomingApi));
  const item = SharedFile.parse(received.items[0]);
  expect(item).toMatchObject({
    name: "Plan.txt",
    role: "editor",
    canEdit: true,
    ref: { root: "shared", version: 1, generation: 1 },
  });
  const route = (id = item.ref.itemId, generation = item.ref.generation) =>
    `${incomingApi}/${id}?generation=${generation}&version=1`;
  expect(await ok(f.alex.request("GET", route()))).toEqual(item);
  const dto = JSON.stringify(received);
  for (const value of [file.id, grant.grantId, f.samId, "Restricted", "Private", "org/"])
    expect(dto).not.toContain(value);
  for (const client of [f.sam, f.victor, f.eve])
    expect((await client.request("GET", route())).status).toBe(404);
  const missing = await f.alex.request("GET", route(randomUUID()));
  expect(missing.status).toBe(404);
  for (const path of [route(file.id), route(item.ref.itemId, 2), `${savedApi}/${file.id}`]) {
    const denied = await f.alex.request("GET", path);
    expect(denied.status).toBe(404);
  }
  expect((await f.alex.request("POST", `${shareApi}/source`, { ref: item.ref })).status).toBe(400);
  await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
  expect((await f.alex.request("GET", route())).status).toBe(404);
  const events = (
    await f.su.query(
      "select stream_id,payload from app.stream_events where type='file_share.changed' order by seq",
    )
  ).rows;
  for (const id of [f.samId, f.alexId])
    expect(events.filter((r) => r.stream_id === `user:${id}`)).toHaveLength(2);
  expect(events).toHaveLength(4);
  for (const event of events) expect(Object.keys(event.payload)).toEqual(["revision"]);
}, 120000);
