import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FolderManifest, FolderWrite, SessionEvent } from "@ocw/contracts";
import { expect, it } from "vitest";
import { sanitizeValue } from "../sanitize.js";
import { workerEnv } from "./adapter-guard.js";
import { enumerateFolder, folderEvent, readFolderFile } from "./boundary.js";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { WorkerRequest, workerFrames } from "./worker-wire.js";

const folderPrivacy = randomUUID().replaceAll("-", "");
const marker = folderPrivacy.slice(0, 16);
const values = [
  "/private/not-a-real-person/" + marker,
  "Q:\\test\\" + marker,
  "\\\\synthetic\\shares\\" + marker,
  ["sk", "proj", folderPrivacy].join("-"),
];
it("rejects private bytes at the opened file and proposal boundaries without producing a redacted substitute", async () => {
  const { root, fs } = await nativeFixture();
  const content = "Exact text " + marker;
  const path = "essay.txt";
  await writeFile(join(root, path), content);
  expect(await readFolderFile(fs, path)).toMatchObject({ text: content, sha256: sha256(content) });
  const write = { op: "write", folderId: randomUUID(), path, text: content, before: { kind: "absent" } };
  expect(FolderWrite.safeParse(write).success).toBe(true);
  for (const text of values) {
    await writeFile(join(root, path), text);
    await expect(readFolderFile(fs, path)).rejects.toMatchObject({ message: "denied" });
    expect(FolderWrite.safeParse({ ...write, text }).success).toBe(false);
    expect(
      FolderManifest.safeParse({
        version: 1,
        complete: true,
        files: [{ path: text, bytes: 0, mode: 0o600, sha256: sha256("") }],
      }).success,
    ).toBe(false);
  }
  await writeFile(join(root, values.at(-1)!), "do not list");
  expect((await enumerateFolder(fs, "")).entries.map((e) => e.path)).toEqual([path]);
});
it("retains safe relative events but prevents adapter metadata, nested causes and field names carrying private locations", () => {
  const clean = {
    type: "runtime.raw",
    rawType: "notice",
    data: { first: "/work/essay.txt", second: "src/notes.ts" },
  } as const;
  expect(folderEvent(clean)).toEqual({ ...clean, data: { first: "essay.txt", second: "src/notes.ts" } });
  for (const text of values) {
    const nested = {
      type: "runtime.raw",
      rawType: "notice",
      data: { cause: { error: [{ message: text }] }, [text]: text },
    } as const;
    const event = folderEvent(nested);
    expect(SessionEvent.safeParse(event).success).toBe(true);
    expect(JSON.stringify(event).includes(marker)).toBe(false);
    const failure = folderEvent({ type: "session.error", message: text });
    expect(JSON.stringify(failure).includes(marker)).toBe(false);
    expect(failure.type).toBe("session.error");
  }
  const branch = { v: "ok", next: undefined as unknown };
  let chain = branch;
  for (let i = 0; i < 40; i++) {
    const child = { v: "ok", next: undefined as unknown };
    chain.next = child;
    chain = child;
  }
  chain.v = values.at(-1)!;
  expect(JSON.stringify(sanitizeValue(branch, [])).includes(marker)).toBe(false);
});
it("carries no proxy authorization into the isolated worker and turns malformed stream data into a fixed failure", async () => {
  const request = { requestId: randomUUID(), ttl: 5000, action: { op: "renew" } };
  expect(WorkerRequest.safeParse(request).success).toBe(true);
  expect(
    WorkerRequest.safeParse({ ...request, action: { ...request.action, token: values.at(-1) } }).success,
  ).toBe(false);
  expect(Object.keys(workerEnv()).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR"]);
  const malformed = Readable.from([Buffer.from("invalid-" + folderPrivacy + "\n")]);
  const error: unknown = await workerFrames(malformed)
    .next()
    .catch((cause: unknown) => cause);
  expect(error).toMatchObject({ message: "invalid" });
  expect(String(error)).not.toContain(folderPrivacy);
});
