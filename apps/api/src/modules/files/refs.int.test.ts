import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FileRef } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileRefResolver, FileViewer } from "../../lib/file-refs";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { workbookBytes } from "../../testing-xlsx";
import { attachmentKey, createObjectStorage } from "../artifact";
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
      sha256: sha256(PLAN),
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
      sha256: sha256(MEMO_V2),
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
      sha256: sha256(PDF),
      agentId: null,
    });
    const attachment = await refs.describe(sam(), { root: "attachment", attachmentId: ids.samPdf });
    expect(attachment).toEqual({
      root: "attachment",
      name: "offer.pdf",
      size: PDF.length,
      contentType: "application/pdf",
      version: sha256(PDF),
      sha256: sha256(PDF),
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

describe("Files previews use the same resolver for every request", () => {
  const pathOf = (kind: string, ref: FileRef) =>
    "/api/v1/files/" + kind + "?ref=" + encodeURIComponent(JSON.stringify(ref));
  const get = (who: TestClient, path: string, range?: string) =>
    fetch(s.stack.baseUrl + path, {
      headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader, ...(range ? { range } : {}) },
    });
  const savedRef = async (name: string, data: Buffer): Promise<FileRef> => {
    const attachmentId = await sendFile(s.sam, novaDm, name, "application/octet-stream", data);
    const result = await ok(
      s.sam.request("POST", "/api/v1/me/saved-files", { attachmentId }) as Promise<Res>,
    );
    return { root: "saved", savedFileId: result.id as string };
  };
  it("opens workbooks only for a current reader, reuses one gzip rendition, and expires inactive previews", async () => {
    const workbook = Buffer.from(
      await workbookBytes({
        sheets: ["Plan", "Actual", "Sales", "Total"].map((name) => ({
          name,
          rows: [
            ["Name", "Count"],
            [name, 1234],
          ],
        })),
      }),
    );
    const ref = await savedRef("summary.xlsx", workbook);
    const route = pathOf("table", ref);
    const find = () =>
      s.su.query(
        "select id,object_key,bytes,last_used_at from app.file_renditions where organization_id=$1 and source_sha256=$2 and kind='table_json'",
        [s.orgA, sha256(workbook)],
      );
    for (const other of [s.alex, s.victor, s.eve]) expect((await get(other, route)).status).toBe(404);
    expect((await find()).rowCount).toBe(0);
    const response = await get(s.sam, route);
    expect(response.status).toBe(200);
    const doc = await response.json();
    expect(doc).toMatchObject({
      sheets: [{ name: "Plan" }, { name: "Actual" }, { name: "Sales" }, { name: "Total" }],
    });
    const rows = (await find()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].object_key).not.toMatch(/summary|xlsx/);
    expect(await (await get(s.sam, route)).json()).toEqual(doc);
    expect((await find()).rows[0].id).toBe(rows[0].id);
    for (const other of [s.alex, s.victor, s.eve]) expect((await get(other, route)).status).toBe(404);
    await s.su.query("update app.file_renditions set last_used_at=now()-interval '31 days' where id=$1", [
      rows[0].id,
    ]);
    const { sweepRenditions } = await import("./renditions");
    await sweepRenditions(
      s.stack.built.core,
      createObjectStorage(s.stack.built.core.env, s.stack.built.core.secretStore),
    );
    expect((await find()).rowCount).toBe(0);
  });
  it("bounds a large delimited table to a UTF-8 prefix before the browser parses it", async () => {
    const text = "Name,Cost\n" + "Books,20\n".repeat(125000);
    const path = pathOf("table/text", await savedRef("sales.csv", Buffer.from(text)));
    const preview = await ok(s.sam.request("GET", path) as Promise<Res>);
    expect(preview.partial).toBe(true);
    expect(Buffer.byteLength(preview.text)).toBeLessThanOrEqual(MIB);
    expect(text.startsWith(preview.text)).toBe(true);
    expect(preview.text.endsWith("\n")).toBe(true);
    for (const other of [s.alex, s.eve]) expect((await get(other, path)).status).toBe(404);
  });
  it("returns one short-lived, typed inline media link without exposing the saved object to another reader", async () => {
    const route = pathOf("media", await savedRef("demo.webm", Buffer.from("small webm fixture")));
    const response = await get(s.sam, route);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const link = (await response.json()) as { url: string; expiresAt: string; contentType: string };
    expect(link.contentType).toBe("video/webm");
    const url = new URL(link.url);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("response-content-type")).toBe("video/webm");
    expect(url.searchParams.get("response-content-disposition")).toMatch(/^inline/);
    expect(await (await fetch(link.url)).text()).toBe("small webm fixture");
    for (const other of [s.alex, s.victor, s.eve]) expect((await get(other, route)).status).toBe(404);
  });
  it("serves a single sandbox range, including suffix ranges, and rechecks every request", async () => {
    await seed(nova, "clip.mp4", "0123456789");
    const ref: FileRef = { root: "sandbox", agentId: nova, path: "clip.mp4" };
    const meta = await get(s.sam, pathOf("media", ref));
    expect(meta.status).toBe(200);
    const { url, contentType } = (await meta.json()) as { url: string; contentType: string };
    expect(contentType).toBe("video/mp4");
    expect(url).toBe(pathOf("media/stream", ref));
    for (const [range, text, contentRange] of [
      ["bytes=1-5", "12345", "bytes 1-5/10"],
      ["bytes=-3", "789", "bytes 7-9/10"],
      [undefined, "0123456789", "bytes 0-9/10"],
    ] as const) {
      const part = await get(s.sam, url, range);
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe(contentRange);
      expect(part.headers.get("content-type")).toBe(contentType);
      expect(await part.text()).toBe(text);
    }
    for (const bad of ["bytes=11-", "bytes=8-5", "bytes=1-3,6-8", "bytes=-0"])
      expect((await get(s.sam, url, bad)).status).toBe(416);
    for (const other of [s.alex, s.victor, s.eve])
      expect((await get(other, url, "bytes=0-3")).status).toBe(404);
  });
  it("converts a document off the request path and sends the cached PDF with restrictive headers", async () => {
    const route = pathOf("document", await savedRef("letter.docx", Buffer.from("word fixture")));
    const pending = await get(s.sam, route);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ status: "converting" });
    await expect
      .poll(async () => {
        const response = await get(s.sam, route);
        if (response.status === 200) {
          expect(response.headers.get("content-type")).toBe("application/pdf");
          expect(response.headers.get("content-security-policy")).toContain("sandbox");
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
          expect((await response.text()).startsWith("%PDF-")).toBe(true);
        }
        return response.status;
      })
      .toBe(200);
    for (const other of [s.alex, s.victor, s.eve]) expect((await get(other, route)).status).toBe(404);
  });
  it("reports closed converter failures only to the authorized reader and retries after the short lease", async () => {
    const route = pathOf("document", await savedRef("stalled.odt", Buffer.from("stalled document")));
    const refusal = async (code: string | null) => {
      const r = await fetch(s.sandboxd.url + "/__control/convert", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(r.status).toBe(200);
    };
    const key = "ocw:files:pdf:" + s.orgA + ":" + sha256("stalled document");
    const redis = s.stack.built.core.bus.pub;
    try {
      for (const code of ["timeout", "busy", "update_pending", "failed", "unavailable"]) {
        await refusal(code);
        expect((await get(s.sam, route)).status).toBe(202);
        await expect.poll(() => redis.get(key), { timeout: 10000 }).toBe(code);
        for (const other of [s.victor, s.alex, s.eve]) expect((await get(other, route)).status).toBe(404);
        const result = await get(s.sam, route);
        expect(result.status).toBe(503);
        expect(await result.json()).toMatchObject({ error: { code } });
        expect(await redis.ttl(key)).toBeGreaterThan(0);
        await redis.del(key);
      }
    } finally {
      await refusal(null);
    }
    expect((await get(s.sam, route)).status).toBe(202);
    await expect.poll(async () => (await get(s.sam, route)).status, { timeout: 10000 }).toBe(200);
  }, 45000);
  it("charges only uncached conversions to the requester and refuses the 31st per hour", async () => {
    const key = "ocw:files:convert:" + s.orgA + ":" + s.samId;
    const redis = s.stack.built.core.bus.pub;
    const ready = pathOf("document", await savedRef("ready.doc", Buffer.from("quota example")));
    const fresh = pathOf("document", await savedRef("fresh.rtf", Buffer.from("next document")));
    await redis.set(key, "29", { EX: 3600 });
    expect((await get(s.alex, ready)).status).toBe(404);
    expect(await redis.get(key)).toBe("29");
    expect((await get(s.sam, ready)).status).toBe(202);
    await expect.poll(async () => (await get(s.sam, ready)).status, { timeout: 10000 }).toBe(200);
    expect(await redis.get(key)).toBe("30");
    const denied = await get(s.sam, fresh);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect((await get(s.sam, ready)).status).toBe(200);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
  }, 30000);
});
