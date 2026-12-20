import { createHash, randomUUID } from "node:crypto";
import { ListMultipartUploadsCommand } from "@aws-sdk/client-s3";
import { PERSONAL_EXPORT_LIMITS as limits } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { createObjectStorage, type ObjectStorage, type ObjectStorageEnv, s3Client } from "../artifact";
import { type ExportPart, partKey, readPart, removePart, storePart } from "./part-store";

let fixture: TestStorage;
let storage: ObjectStorage;
beforeAll(async () => {
  fixture = await startTestStorage();
  const resolved = createObjectStorage(
    fixture.env as unknown as ObjectStorageEnv,
    createEnvFileSecretStore(fixture.env),
  );
  if (!resolved) throw new Error("No test store");
  storage = resolved;
});
afterAll(async () => {
  await fixture?.stop();
});
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const target = {
  organizationId: randomUUID(),
  exportId: randomUUID(),
  generationId: randomUUID(),
  attemptId: randomUUID(),
};
const part = (no: number, body: Uint8Array): ExportPart => ({
  ...target,
  partId: randomUUID(),
  partNo: no,
  bytes: body.byteLength,
  digest: digest(body),
});

it("uses single bounded PUTs, detects a late completion and verifies both integrity and absence on Garage", async () => {
  const signal = AbortSignal.timeout(45000);
  const one = Buffer.alloc(limits.partBytes, 0x61),
    two = Buffer.from("Approved archive tail");
  const first = part(1, one),
    second = part(2, two);
  expect(partKey(first)).not.toBe(partKey(second));
  expect(() => partKey({ ...first, key: "somewhere-else" } as ExportPart)).toThrow();
  const calls: string[] = [];
  const store: ObjectStorage = {
    ...storage,
    async put(key, body, type, signal) {
      calls.push(key);
      await storage.put(key, body, type, signal);
    },
    async putStream() {
      throw new Error("Unexpected multipart operation");
    },
  };
  await storePart(store, first, one, signal);
  expect((await storage.head(partKey(first)))?.size).toBe(one.length);
  expect(digest(await readPart(store, first, signal))).toBe(digest(one));
  await expect(storePart(store, first, two, signal)).rejects.toThrow();
  const late = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>();
  const delayed = storePart(
    {
      ...store,
      async put(key, body, type, signal) {
        started.resolve();
        await late.promise;
        await store.put(key, body, type, signal);
        throw new Error("Lost acknowledgement");
      },
    },
    second,
    two,
    signal,
  );
  await started.promise;
  await removePart(store, second);
  expect(await storage.head(partKey(second))).toBeNull();
  late.resolve();
  await expect(delayed).rejects.toThrow();
  expect(digest(await readPart(store, second, signal))).toBe(second.digest);
  expect(calls).toEqual([partKey(first), partKey(second)]);
  await storage.put(partKey(second), Buffer.alloc(two.length), "application/octet-stream");
  await expect(readPart(store, second, signal)).rejects.toThrow();
  await expect(readPart(store, { ...second, bytes: two.length - 1 }, signal)).rejects.toThrow();
  await expect(storePart(store, { ...second, bytes: limits.partBytes + 1 }, two, signal)).rejects.toThrow();
  await expect(storePart(store, second, two, AbortSignal.abort())).rejects.toThrow();
  for (const p of [first, second]) {
    await removePart(store, p);
    await removePart(store, p);
    expect(await storage.head(partKey(p))).toBeNull();
  }
  expect(calls).toHaveLength(2);
}, 60000);
it("records the adapter and pinned test bucket's multipart listing capability without starting a multipart upload", async () => {
  expect("listMultipartUploads" in storage).toBe(false);
  const s3 = s3Client(fixture.endpoint, "garage", {
    accessKeyId: fixture.env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: fixture.env.OCW_S3_SECRET_ACCESS_KEY!,
  });
  try {
    const probe = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: storage.bucket, Prefix: "personal-exports/" }),
    );
    expect(probe.Uploads ?? []).toHaveLength(0);
    expect(probe.IsTruncated).not.toBe(true);
  } finally {
    s3.destroy();
  }
});
