import { randomUUID } from "node:crypto";
import { HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import {
  attachmentKey,
  createObjectStorage,
  ObjectNotFoundError,
  type ObjectStorage,
  type ObjectStorageEnv,
  s3Client,
} from "./storage";

/**
 * 07.25 D-03, D-44: `ObjectStorage.copy` on a real Garage (RESEARCH assumption A2). The copy is a server-side object of
 * its own: the source can go and the copy stays, with the content type the caller gave.
 */

let storage: TestStorage;
let objects: ObjectStorage;
let s3: S3Client;

async function text(key: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of await objects.stream(key)) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

const enc = (s: string) => new TextEncoder().encode(s);

/** Ids-only keys, as every caller builds them (an attachment original and a Saved file version). */
function keys() {
  const org = randomUUID();
  return {
    src: attachmentKey(org, randomUUID(), randomUUID(), "original"),
    dst: `org/${org}/saved/${randomUUID()}/${randomUUID()}/v1`,
  };
}

beforeAll(async () => {
  storage = await startTestStorage();
  const env = storage.env as unknown as ObjectStorageEnv;
  objects = createObjectStorage(env, createEnvFileSecretStore(storage.env))!;
  s3 = s3Client(storage.endpoint, "garage", {
    accessKeyId: storage.env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: storage.env.OCW_S3_SECRET_ACCESS_KEY!,
  });
});

afterAll(async () => {
  s3?.destroy();
  await storage?.stop();
});

describe("ObjectStorage.copy (07.25 D-03)", () => {
  it("the copy is an independent object: deleting the source leaves the copy readable", async () => {
    const { src, dst } = keys();
    await objects.put(src, enc("hello Sam"), "text/plain");
    await objects.copy(src, dst, "text/plain");
    await objects.remove([src]);
    expect(await objects.head(src)).toBeNull();
    expect(await text(dst)).toBe("hello Sam");
    expect(await objects.head(dst)).toEqual({ size: 9 });
  });

  it("copying a missing key throws ObjectNotFoundError", async () => {
    const { src, dst } = keys();
    await expect(objects.copy(src, dst, "text/plain")).rejects.toBeInstanceOf(ObjectNotFoundError);
    expect(await objects.head(dst)).toBeNull();
  });

  it("the copy keeps the given content type", async () => {
    const { src, dst } = keys();
    await objects.put(src, enc("# Notes\n"), "application/octet-stream");
    await objects.copy(src, dst, "text/markdown");
    const head = await s3.send(new HeadObjectCommand({ Bucket: objects.bucket, Key: dst }));
    expect(head.ContentType).toBe("text/markdown");
    expect(await text(dst)).toBe("# Notes\n");
    // The source is untouched by the copy.
    const before = await s3.send(new HeadObjectCommand({ Bucket: objects.bucket, Key: src }));
    expect(before.ContentType).toBe("application/octet-stream");
  });
});
