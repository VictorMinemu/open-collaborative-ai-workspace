import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SkillsStack } from "../../testing-skills";
import { uploadAttachment } from "../../testing-storage";
import { attachmentKey } from "../artifact";
import { fixtureContext, miniAppStack, privateInput } from "./fixtures";
import { miniAppSourceHash } from "./mini-app-version";
import { appObjectKeys, attachmentSource, promoteAppObject, readAppObject, stageAppObject } from "./objects";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("isolates immutable bytes, refuses replacement, truncation, wrong digest and a missing object", async () => {
  const { storage } = fixtureContext(s);
  const data = Buffer.from(privateInput().source);
  const row = {
    id: randomUUID(),
    organizationId: s.orgA,
    appId: randomUUID(),
    sourceHash: miniAppSourceHash(data),
    bytes: data.length,
  };
  const keys = appObjectKeys(row);
  expect(keys.stage).not.toBe(keys.version);
  expect(keys.stage).toContain(s.orgA);
  await stageAppObject(storage, row, data);
  await expect(stageAppObject(storage, row, data)).rejects.toThrow();
  await storage.put(keys.stage, data.subarray(1), "text/plain");
  await expect(promoteAppObject(storage, row)).rejects.toThrow();
  expect(await storage.head(keys.version)).toBeNull();
  await storage.put(keys.stage, data, "text/plain");
  await promoteAppObject(storage, row);
  expect(Buffer.from(await readAppObject(storage, row))).toEqual(data);
  await storage.put(keys.stage, Buffer.alloc(data.length), "text/plain");
  await expect(promoteAppObject(storage, row)).rejects.toThrow();
  expect(Buffer.from(await readAppObject(storage, row))).toEqual(data);
  await storage.put(keys.version, Buffer.alloc(data.length), "text/plain");
  await expect(readAppObject(storage, row)).rejects.toThrow();
  await storage.remove([keys.version]);
  await expect(readAppObject(storage, row)).rejects.toThrow();
  await expect(
    stageAppObject(
      {
        ...storage,
        put: async () => {
          throw new Error("storage offline");
        },
      },
      { ...row, id: randomUUID() },
      data,
    ),
  ).rejects.toThrow("Mini app unavailable");
});

it("reads only current original attachment bytes through the owning module", async () => {
  const ctx = fixtureContext(s);
  const room = String(
    (await ok(s.sam.request("POST", "/api/v1/channels", { name: "mini-app-source", visibility: "private" })))
      .id,
  );
  const bytes = Buffer.from(privateInput().source);
  const id = await uploadAttachment(s.sam, room, { name: "source.txt", type: "text/plain", bytes });
  await ok(
    s.sam.request("POST", "/api/v1/conversations/" + room + "/messages", {
      body: "Fixture",
      attachmentIds: [id],
    }),
  );
  const get = (userId: string, organizationId = s.orgA) =>
    attachmentSource(ctx, { organizationId, userId }, id);
  expect(Buffer.from(await get(s.samId))).toEqual(bytes);
  await expect(get(s.anaId)).rejects.toThrow();
  await expect(get(s.leoId, s.orgB)).rejects.toThrow();
  const key = attachmentKey(s.orgA, room, id, "original");
  await ctx.storage.put(key, Buffer.from([0x80]), "text/plain");
  await expect(get(s.samId)).rejects.toThrow();
  await ctx.storage.put(key, bytes, "text/plain");
  await s.su.query(
    "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
    [s.orgA, s.samId],
  );
  await expect(get(s.samId)).rejects.toThrow();
});
