import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FileRef } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileRefResolver, FileViewer } from "../../lib/file-refs";
import type { TestClient } from "../../testing";
import { ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { attachmentKey } from "../artifact";
import { savedKey } from "./index";

/**
 * 07.25-14 (AGS3-01, AGS3-08; D-02, D-20, D-44): `core.fileRefs`, the one resolver of a `FileRef` in the four roots,
 * as a viewer and without a request. Each root is decided by its owner module (chat's attachment read rule, the Saved
 * row's owner, the memory audience rule, the bot's `sandbox.files`), and a missing file and a file the viewer may not
 * read answer the same null in every method. Real PostgreSQL + Redis + Garage + the fake sandboxd.
 *
 * Cast: Sam (the stack's `sam`) owns the personal bot Nova (and so configures its sandbox), writes in his DM with it,
 * keeps a memory file with it and Saved files; Ana (the stack's `alex` client) is a member of the same organization
 * with her own personal bot and her own files; Scout is a team bot Sam does not configure; Eve is organization B's
 * admin (cross-tenant).
 */

let storage: TestStorage;
let s: SandboxStack;
let refs: FileRefResolver;
let nova: string;
let novaDm: string;
let anaBot: string;
let anaDm: string;

const PDF = Buffer.from(
  "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
  "latin1",
);
const BIG = randomBytes(3 * 1024 * 1024);
const BIG_TEXT = "x".repeat(3 * 1024 * 1024);
const PLAN = "# Plan\n\n- ship the files page\n";
const MEMO_V1 = "# Sam's notes with Nova\n\nfirst\n";
const MEMO_V2 = "# Sam's notes with Nova\n\nsecond\n";
const MIB = 1024 * 1024;
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

const ids = {} as {
  samPdf: string;
  samBig: string;
  anaPdf: string;
  savedPdf: string;
  savedBig: string;
  anaSaved: string;
  samMemo: string;
  anaMemo: string;
};

const sam = (): FileViewer => ({ organizationId: s.orgA, userId: s.samId });
const ana = (): FileViewer => ({ organizationId: s.orgA, userId: s.alexId });

async function sendFile(who: TestClient, conversationId: string, name: string, type: string, bytes: Buffer) {
  const attachmentId = await uploadAttachment(who, conversationId, { name, type, bytes });
  await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  return attachmentId;
}

/** A file written straight into the fake sandboxd (the bot's workspace), as the bot would have. */
async function seed(agentId: string, path: string, content: string) {
  const res = await fetch(`${s.sandboxd.url}/v1/files/write`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.sandboxd.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      target: { orgId: s.orgA, agentId },
      path,
      content,
      encoding: "utf8",
      mode: "overwrite",
    }),
  });
  expect(res.status).toBe(200);
}

/** `who`'s personal memory file with `agentId` at `path`. */
async function memo(who: TestClient, agentId: string, path: string, content: string): Promise<string> {
  const scope = await ok(
    who.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId }) as Promise<Res>,
  );
  const file = await ok(
    who.request("POST", `/api/v1/memory/scopes/${scope.id}/files`, { path, content }) as Promise<Res>,
  );
  return file.id as string;
}

/** All three methods for one ref: `null` from each, or the three answers. */
async function all(viewer: FileViewer, ref: FileRef) {
  return {
    describe: await refs.describe(viewer, ref),
    readBytes: await refs.readBytes(viewer, ref, { maxBytes: 8 * MIB }),
    copySource: await refs.copySource(viewer, ref),
  };
}
const NOTHING = { describe: null, readBytes: null, copySource: null };

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  const resolver = s.stack.built.core.fileRefs;
  if (!resolver) throw new Error("core.fileRefs is not set");
  refs = resolver;

  const n = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  nova = n.agent.id as string;
  novaDm = n.dmId as string;
  const a = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  anaBot = a.agent.id as string;
  anaDm = a.dmId as string;

  ids.samPdf = await sendFile(s.sam, novaDm, "offer.pdf", "application/pdf", PDF);
  ids.samBig = await sendFile(s.sam, novaDm, "big.bin", "application/octet-stream", BIG);
  ids.anaPdf = await sendFile(s.alex, anaDm, "ana.pdf", "application/pdf", PDF);
  const saveOf = async (who: TestClient, attachmentId: string) =>
    (await ok(who.request("POST", "/api/v1/me/saved-files", { attachmentId }) as Promise<Res>)).id as string;
  ids.savedPdf = await saveOf(s.sam, ids.samPdf);
  ids.savedBig = await saveOf(s.sam, ids.samBig);
  ids.anaSaved = await saveOf(s.alex, ids.anaPdf);

  ids.samMemo = await memo(s.sam, nova, "notes/plan.md", MEMO_V1);
  await ok(
    s.sam.request("PUT", `/api/v1/memory/files/${ids.samMemo}`, {
      content: MEMO_V2,
      expectedVersion: 1,
    }) as Promise<Res>,
  );
  ids.anaMemo = await memo(s.alex, anaBot, "notes/mine.md", "# Ana only\n");

  await seed(nova, "notes/plan.md", PLAN);
  await seed(nova, "notes/big.txt", BIG_TEXT);
  await seed(s.scoutId, "notes/plan.md", PLAN);
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("core.fileRefs (07.25-14)", () => {
  it("missing and unreadable answer the same null in every root", async () => {
    const missing: FileRef[] = [
      { root: "attachment", attachmentId: randomUUID() },
      { root: "saved", savedFileId: randomUUID() },
      { root: "memory", fileId: randomUUID() },
      { root: "sandbox", agentId: randomUUID(), path: "notes/plan.md" },
      { root: "sandbox", agentId: nova, path: "notes/missing.md" },
    ];
    const unreadable: FileRef[] = [
      { root: "attachment", attachmentId: ids.anaPdf },
      { root: "saved", savedFileId: ids.anaSaved },
      { root: "memory", fileId: ids.anaMemo },
      // A team bot Sam does not configure, with a file in its sandbox.
      { root: "sandbox", agentId: s.scoutId, path: "notes/plan.md" },
    ];
    for (const ref of [...missing, ...unreadable]) expect(await all(sam(), ref)).toEqual(NOTHING);

    // Ana reads her own, so the null above is the decision, not a broken fixture.
    expect((await refs.describe(ana(), { root: "attachment", attachmentId: ids.anaPdf }))?.name).toBe(
      "ana.pdf",
    );
    expect((await refs.describe(ana(), { root: "saved", savedFileId: ids.anaSaved }))?.name).toBe("ana.pdf");
    expect((await refs.describe(ana(), { root: "memory", fileId: ids.anaMemo }))?.name).toBe("mine.md");

    // And Sam's own files are just as unreadable for Ana.
    for (const ref of [
      { root: "attachment", attachmentId: ids.samPdf },
      { root: "saved", savedFileId: ids.savedPdf },
      { root: "memory", fileId: ids.samMemo },
    ] satisfies FileRef[]) {
      expect(await all(ana(), ref)).toEqual(NOTHING);
    }
  });

  it("a sandbox ref is described for its configurer with size and sha256 version, and is null for a member who may not manage it", async () => {
    const ref: FileRef = { root: "sandbox", agentId: nova, path: "notes/plan.md" };
    expect(await refs.describe(sam(), ref)).toEqual({
      root: "sandbox",
      name: "plan.md",
      size: Buffer.byteLength(PLAN),
      contentType: "text/markdown",
      version: sha256(PLAN),
      agentId: nova,
    });
    const read = await refs.readBytes(sam(), ref, { maxBytes: MIB });
    if (!read || read === "too_large") throw new Error(`expected bytes, got ${String(read)}`);
    expect(read.bytes.equals(Buffer.from(PLAN))).toBe(true);
    expect(read.description.version).toBe(sha256(PLAN));

    expect(await all(ana(), ref)).toEqual(NOTHING);
  });

  it("copySource is null for memory and sandbox refs (D-44); attachments and Saved files name their object", async () => {
    expect(await refs.copySource(sam(), { root: "memory", fileId: ids.samMemo })).toBeNull();
    expect(
      await refs.copySource(sam(), { root: "sandbox", agentId: nova, path: "notes/plan.md" }),
    ).toBeNull();

    expect(await refs.copySource(sam(), { root: "attachment", attachmentId: ids.samPdf })).toEqual({
      objectKey: attachmentKey(s.orgA, novaDm, ids.samPdf, "original"),
      filename: "offer.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF.length,
      sha256: sha256(PDF),
      copiedFromKind: "attachment",
    });
    expect(await refs.copySource(sam(), { root: "saved", savedFileId: ids.savedPdf })).toEqual({
      objectKey: savedKey(s.orgA, s.samId, ids.savedPdf, 1),
      filename: "offer.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF.length,
      sha256: sha256(PDF),
      copiedFromKind: "saved",
    });
  });

  it("readBytes over maxBytes answers too_large (attachment, Saved, sandbox); under it, the exact bytes", async () => {
    const big: FileRef[] = [
      { root: "attachment", attachmentId: ids.samBig },
      { root: "saved", savedFileId: ids.savedBig },
      { root: "sandbox", agentId: nova, path: "notes/big.txt" },
    ];
    for (const ref of big) expect(await refs.readBytes(sam(), ref, { maxBytes: MIB })).toBe("too_large");

    const bytesOf = async (ref: FileRef, maxBytes = 8 * MIB) => {
      const r = await refs.readBytes(sam(), ref, { maxBytes });
      if (!r || r === "too_large") throw new Error(`expected bytes for ${ref.root}, got ${String(r)}`);
      return r.bytes;
    };
    expect((await bytesOf({ root: "attachment", attachmentId: ids.samBig })).equals(BIG)).toBe(true);
    expect((await bytesOf({ root: "saved", savedFileId: ids.savedBig })).equals(BIG)).toBe(true);
    expect((await bytesOf({ root: "attachment", attachmentId: ids.samPdf }, PDF.length)).equals(PDF)).toBe(
      true,
    );
    expect((await bytesOf({ root: "memory", fileId: ids.samMemo })).toString("utf8")).toBe(MEMO_V2);
    expect(await refs.readBytes(sam(), { root: "memory", fileId: ids.samMemo }, { maxBytes: 4 })).toBe(
      "too_large",
    );
  });

  it("version is the memory revision, the Saved row version, the attachment sha256, the sandbox sha256 (as strings)", async () => {
    const memory = await refs.describe(sam(), { root: "memory", fileId: ids.samMemo });
    expect(memory).toEqual({
      root: "memory",
      name: "plan.md",
      size: Buffer.byteLength(MEMO_V2),
      contentType: "text/markdown",
      version: "2",
      agentId: null,
      locator: { root: "memory", scopeId: expect.any(String), path: "notes/plan.md" },
    });
    const saved = await refs.describe(sam(), { root: "saved", savedFileId: ids.savedPdf });
    expect(saved).toEqual({
      root: "saved",
      name: "offer.pdf",
      size: PDF.length,
      contentType: "application/pdf",
      version: "1",
      agentId: null,
    });
    const attachment = await refs.describe(sam(), { root: "attachment", attachmentId: ids.samPdf });
    expect(attachment).toEqual({
      root: "attachment",
      name: "offer.pdf",
      size: PDF.length,
      contentType: "application/pdf",
      version: sha256(PDF),
      agentId: null,
      locator: { root: "attachment", conversationId: novaDm, messageId: expect.any(String) },
    });
    const sandbox = await refs.describe(sam(), { root: "sandbox", agentId: nova, path: "notes/big.txt" });
    expect(sandbox?.version).toBe(sha256(BIG_TEXT));
    expect(sandbox?.size).toBe(BIG_TEXT.length);
  });

  it("describe with { version: false } names a sandbox file from a stat, never downloading it (07.25-29)", async () => {
    const ref: FileRef = { root: "sandbox", agentId: nova, path: "notes/big.txt" };
    const before = s.sandboxd.stats().calls;
    expect(await refs.describe(sam(), ref, { version: false })).toEqual({
      root: "sandbox",
      name: "big.txt",
      size: BIG_TEXT.length,
      contentType: "text/plain",
      version: null,
      agentId: nova,
    });
    const after = s.sandboxd.stats().calls;
    expect(after.filesDownload ?? 0).toBe(before.filesDownload ?? 0);
    expect(after.filesStat ?? 0).toBe((before.filesStat ?? 0) + 1);
    // The same decision: a member who may not manage the sandbox gets null, and nothing is stat'ed for her.
    expect(await refs.describe(ana(), ref, { version: false })).toBeNull();
    expect(s.sandboxd.stats().calls.filesStat ?? 0).toBe(after.filesStat ?? 0);
  });

  it("cross-tenant null: organization B's admin, and the same person claiming organization A", async () => {
    const acme: FileRef[] = [
      { root: "attachment", attachmentId: ids.samPdf },
      { root: "saved", savedFileId: ids.savedPdf },
      { root: "memory", fileId: ids.samMemo },
      { root: "sandbox", agentId: nova, path: "notes/plan.md" },
    ];
    for (const viewer of [
      { organizationId: s.orgB, userId: s.eveId },
      { organizationId: s.orgA, userId: s.eveId },
    ]) {
      for (const ref of acme) expect(await all(viewer, ref)).toEqual(NOTHING);
    }
  });

  it("a malformed id answers null, never a database error", async () => {
    const bad = { root: "attachment", attachmentId: "not-a-uuid" } as unknown as FileRef;
    expect(await all(sam(), bad)).toEqual(NOTHING);
    const badSaved = { root: "saved", savedFileId: "x" } as unknown as FileRef;
    expect(await all(sam(), badSaved)).toEqual(NOTHING);
    const badMemory = { root: "memory", fileId: "x" } as unknown as FileRef;
    expect(await all(sam(), badMemory)).toEqual(NOTHING);
  });
});
