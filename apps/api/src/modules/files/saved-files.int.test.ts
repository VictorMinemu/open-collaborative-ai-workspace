import { createHash, randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";
import { FILE_SENTENCES, SAVED_FILES_MAX_BYTES, SAVED_FILES_MAX_COUNT, SavedFile } from "@ocw/contracts";
import Fastify from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../core";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, TEST_BUCKET, type TestStorage, uploadAttachment } from "../../testing-storage";
import { attachmentKey, s3Client } from "../artifact";
import { registerCopyRoutes } from "./copy-routes";
import type { FilesRouteCtx } from "./index";
import { registerPreviewRoutes } from "./preview-route";
import { registerUploadsRoutes } from "./uploads";

/**
 * 07.25-14 (AGS3-02, AGS3-08; D-03, D-07, D-38, D-44; UI-SPEC R13, § 12): Save to Files. A person copies a chat
 * attachment they can read into their own private Saved space (an independent object under
 * `org/<org>/saved/<owner>/<savedFileId>/v<n>`, kept when the message goes), lists it and reads the quota. Nobody else
 * ever sees it: another member, an admin and another organization list nothing and cannot save someone else's file.
 * The 1 GiB / 2,000 files cap is checked under a per-person lock before any byte is copied. Real PostgreSQL + Redis +
 * Garage (and the fake sandboxd of the shared sandbox stack, unused here).
 *
 * Cast: Sam (the stack's `sam`) owns the personal bot Nova and writes in his DM with it; Ana (the stack's `alex` client)
 * is a member of the same organization with her own personal bot; Víctor is the organization's admin; Eve (the
 * stack's `eve`) is organization B's admin (the cross-tenant member).
 */

let storage: TestStorage;
let s: SandboxStack;
let s3: S3Client;
let novaId: string;
let novaDm: string;
let anaDm: string;

const PDF = Buffer.from(
  "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n",
  "latin1",
);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const savedKey = (savedFileId: string, version = 1) =>
  `org/${s.orgA}/saved/${s.samId}/${savedFileId}/v${version}`;

/** `who` uploads `name` into `conversationId` and sends it with a message; the attachment and the message ids. */
async function sendFile(
  who: TestClient,
  conversationId: string,
  name: string,
  bytes: Buffer = PDF,
  type = "application/pdf",
) {
  const attachmentId = await uploadAttachment(who, conversationId, { name, type, bytes });
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  return { attachmentId, messageId: msg.id as string };
}

const save = (who: TestClient, attachmentId: string) =>
  who.request("POST", "/api/v1/me/saved-files", { attachmentId }) as Promise<Res>;
const list = async (who: TestClient) =>
  (await ok(who.request("GET", "/api/v1/me/saved-files") as Promise<Res>)).items as Json[];

async function objectBytes(key: string): Promise<Buffer | null> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  } catch {
    return null;
  }
}

/** Every object under Sam's Saved prefix. */
async function samSavedObjects(): Promise<string[]> {
  const res = await s3.send(
    new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: `org/${s.orgA}/saved/${s.samId}/` }),
  );
  return (res.Contents ?? []).map((o) => o.Key!).sort();
}

/** A raw GET with `who`'s cookies (to read response headers). */
const rawGet = (who: TestClient, path: string) =>
  fetch(`${s.stack.baseUrl}${path}`, { headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader } });

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  s3 = s3Client(storage.endpoint, "garage", {
    accessKeyId: storage.env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: storage.env.OCW_S3_SECRET_ACCESS_KEY!,
  });
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  anaDm = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).dmId as string;
}, 240_000);

afterAll(async () => {
  s3?.destroy();
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("Save to Files (07.25-14 tracer)", () => {
  it("Sam saves an attachment of his DM with Nova; GET /me/saved-files lists it with size, sha256 and version 1; deleting the message keeps the saved copy", async () => {
    const { attachmentId, messageId } = await sendFile(s.sam, novaDm, "offer.pdf");

    const saved = SavedFile.parse(await ok(save(s.sam, attachmentId)));
    expect(saved).toMatchObject({
      folder: "",
      name: "offer.pdf",
      size: PDF.length,
      contentType: "application/pdf",
      sha256: sha256(PDF),
      version: 1,
    });
    expect((await list(s.sam)).map((f) => f.id)).toContain(saved.id);

    // The copy is an object of its own under Sam's Saved prefix (ids only).
    expect((await objectBytes(savedKey(saved.id)))?.equals(PDF)).toBe(true);

    // Sam deletes the message, and the original object goes too (what the attachment sweeper does later).
    await ok(s.sam.request("DELETE", `/api/v1/messages/${messageId}`) as Promise<Res>);
    await s3.send(
      new DeleteObjectCommand({
        Bucket: TEST_BUCKET,
        Key: attachmentKey(s.orgA, novaDm, attachmentId, "original"),
      }),
    );

    const after = (await list(s.sam)).find((f) => f.id === saved.id);
    expect(after).toMatchObject({ name: "offer.pdf", size: PDF.length, sha256: sha256(PDF), version: 1 });
    expect((await objectBytes(savedKey(saved.id)))?.equals(PDF)).toBe(true);

    // The deleted message's attachment can no longer be saved (it isn't readable anymore).
    const again = await save(s.sam, attachmentId);
    expect(again.status).toBe(404);
    expect(codeOf(again)).toBe("file_not_found");
  });

  it("saving the same attachment again yields `quote (2).pdf`, then `quote (3).pdf`", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "quote.pdf");
    const names: string[] = [];
    for (let i = 0; i < 3; i++) names.push((await ok(save(s.sam, attachmentId))).name as string);
    expect(names).toEqual(["quote.pdf", "quote (2).pdf", "quote (3).pdf"]);
    const mine = (await list(s.sam)).map((f) => f.name);
    expect(mine).toEqual(expect.arrayContaining(["quote.pdf", "quote (2).pdf", "quote (3).pdf"]));
  });

  it("each save is audited `file.saved` with ids and sizes only and announced on Sam's `user:` stream only", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "audit-me.pdf");
    const saved = await ok(save(s.sam, attachmentId));

    const audit = await s.su.query(
      "select actor_kind, actor_id, user_id, resource_type, resource_id, metadata from app.audit_events where action = 'file.saved' and resource_id = $1",
      [saved.id],
    );
    expect(audit.rows).toHaveLength(1);
    const row = audit.rows[0];
    expect(row).toMatchObject({
      actor_kind: "user",
      actor_id: s.samId,
      user_id: s.samId,
      resource_type: "saved_file",
      resource_id: saved.id,
    });
    expect(Object.keys(row.metadata).sort()).toEqual(["savedFileId", "size", "version"]);
    expect(row.metadata).toEqual({ savedFileId: saved.id, size: PDF.length, version: 1 });

    const events = async (streamId: string) =>
      (
        await s.su.query(
          "select payload from app.stream_events where stream_id = $1 and type = 'saved_file.created'",
          [streamId],
        )
      ).rows.map((r) => r.payload as Json);
    expect((await events(`user:${s.samId}`)).filter((p) => p.savedFileId === saved.id)).toEqual([
      { savedFileId: saved.id },
    ]);
    expect(await events(`user:${s.alexId}`)).toEqual([]);
    expect(await events(`user:${s.victorId}`)).toEqual([]);
    expect(await events(`org:${s.orgA}`)).toEqual([]);
  });

  it("other member, admin and cross-tenant see nothing and cannot save someone else's file", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "private.pdf");
    const mine = await ok(save(s.sam, attachmentId));
    expect((await list(s.sam)).length).toBeGreaterThan(0);

    // Ana saves one of her own so her list is not trivially empty; none of Sam's ever shows.
    const anaFile = await sendFile(s.alex, anaDm, "ana.pdf");
    const anaSaved = await ok(save(s.alex, anaFile.attachmentId));
    const anaList = await list(s.alex);
    expect(anaList.map((f) => f.id)).toEqual([anaSaved.id]);
    expect(await list(s.victor)).toEqual([]);
    expect(await list(s.eve)).toEqual([]);
    expect((await list(s.sam)).map((f) => f.id)).not.toContain(anaSaved.id);

    // Saving someone else's attachment, or an unknown id: the same 404 and sentence, nothing written.
    for (const who of [s.alex, s.victor, s.eve]) {
      const r = await save(who, attachmentId);
      expect(r.status).toBe(404);
      expect(r.body?.error).toEqual({ code: "file_not_found", message: FILE_SENTENCES.file_not_found });
    }
    const unknown = await save(s.sam, randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body?.error).toEqual({ code: "file_not_found", message: FILE_SENTENCES.file_not_found });
    expect(await list(s.victor)).toEqual([]);
    expect(await list(s.eve)).toEqual([]);
    expect((await list(s.alex)).map((f) => f.id)).toEqual([anaSaved.id]);

    // The rows themselves: only Sam's own, whatever the reader asks (RLS backstop under the owner filter).
    const counts = await s.su.query(
      "select owner_user_id, count(*)::int as n from app.saved_files where id = $1 group by owner_user_id",
      [mine.id],
    );
    expect(counts.rows).toEqual([{ owner_user_id: s.samId, n: 1 }]);
  });

  it("GET /me/saved-files/quota reports Sam's own use and the limits, no-store", async () => {
    const res = await rawGet(s.sam, "/api/v1/me/saved-files/quota");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const quota = (await res.json()) as Json;
    const sums = await s.su.query(
      "select coalesce(sum(size_bytes), 0)::bigint as bytes, count(*)::int as n from app.saved_files where owner_user_id = $1",
      [s.samId],
    );
    expect(quota).toEqual({
      usedBytes: Number(sums.rows[0].bytes),
      maxBytes: SAVED_FILES_MAX_BYTES,
      usedCount: sums.rows[0].n,
      maxCount: SAVED_FILES_MAX_COUNT,
    });

    const listRes = await rawGet(s.sam, "/api/v1/me/saved-files");
    expect(listRes.headers.get("cache-control")).toBe("no-store");

    // Ana's quota counts only Ana's files.
    const ana = await ok(s.alex.request("GET", "/api/v1/me/saved-files/quota") as Promise<Res>);
    expect(ana.usedCount).toBe(1);
  });

  it("over quota: 409 with the § 12 sentence and no object written (bytes, then files)", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "too-much.pdf");
    const filler = async (sql: string, params: unknown[]) => s.su.query(sql, params);
    const before = await samSavedObjects();
    const used = Number(
      (
        await s.su.query(
          "select coalesce(sum(size_bytes), 0)::bigint as b from app.saved_files where owner_user_id = $1",
          [s.samId],
        )
      ).rows[0].b,
    );

    // Bytes: one byte short of room for this file.
    await filler(
      `insert into app.saved_files (organization_id, owner_user_id, folder, name, object_key, size_bytes, content_type, sha256)
       values ($1, $2, 'filler/', 'big.bin', 'unused', $3, 'application/octet-stream', $4)`,
      [s.orgA, s.samId, SAVED_FILES_MAX_BYTES - used - PDF.length + 1, sha256(Buffer.from("x"))],
    );
    try {
      const r = await save(s.sam, attachmentId);
      expect(r.status).toBe(409);
      expect(r.body?.error).toMatchObject({
        code: "saved_files_full_bytes",
        message: "Your saved files are full (1 GB). Delete some to save this one.",
      });
      expect(await samSavedObjects()).toEqual(before);
    } finally {
      await filler("delete from app.saved_files where owner_user_id = $1 and folder = 'filler/'", [s.samId]);
    }

    // Files: 2,000 already there.
    const count = (
      await s.su.query("select count(*)::int as n from app.saved_files where owner_user_id = $1", [s.samId])
    ).rows[0].n as number;
    await filler(
      `insert into app.saved_files (organization_id, owner_user_id, folder, name, object_key, size_bytes, content_type, sha256)
       select $1, $2, 'filler/', 'f' || g, 'unused', 0, 'application/octet-stream', $4
       from generate_series(1, $3::int) g`,
      [s.orgA, s.samId, SAVED_FILES_MAX_COUNT - count, sha256(Buffer.from("x"))],
    );
    try {
      const r = await save(s.sam, attachmentId);
      expect(r.status).toBe(409);
      expect(r.body?.error).toMatchObject({
        code: "saved_files_full_count",
        message: FILE_SENTENCES.saved_files_full_count,
      });
      expect(await samSavedObjects()).toEqual(before);
    } finally {
      await filler("delete from app.saved_files where owner_user_id = $1 and folder = 'filler/'", [s.samId]);
    }

    // With room again, the same file saves.
    expect((await ok(save(s.sam, attachmentId))).name).toBe("too-much.pdf");
  });

  it("two saves racing for room for one: exactly one lands, the other is refused and leaves no object", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "race.pdf");
    const used = Number(
      (
        await s.su.query(
          "select coalesce(sum(size_bytes), 0)::bigint as b from app.saved_files where owner_user_id = $1",
          [s.samId],
        )
      ).rows[0].b,
    );
    await s.su.query(
      `insert into app.saved_files (organization_id, owner_user_id, folder, name, object_key, size_bytes, content_type, sha256)
       values ($1, $2, 'filler/', 'big.bin', 'unused', $3, 'application/octet-stream', $4)`,
      [s.orgA, s.samId, SAVED_FILES_MAX_BYTES - used - PDF.length, sha256(Buffer.from("x"))],
    );
    try {
      const before = await samSavedObjects();
      const results = await Promise.all([save(s.sam, attachmentId), save(s.sam, attachmentId)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const refused = results.find((r) => r.status === 409)!;
      expect(codeOf(refused)).toBe("saved_files_full_bytes");
      const landed = results.find((r) => r.status === 200)!.body as Json;
      expect(await samSavedObjects()).toEqual([...before, savedKey(landed.id)].sort());
    } finally {
      await s.su.query("delete from app.saved_files where owner_user_id = $1 and folder = 'filler/'", [
        s.samId,
      ]);
    }
  });
});

// ---------------------------------------------------------------- 07.25-26: open, fetch, rename, move, delete

const TEXT = (s: string) => Buffer.from(s, "utf8");
const savedPath = (id: string, suffix = "") => `/api/v1/me/saved-files/${id}${suffix}`;
const patch = (who: TestClient, id: string, body: Json) =>
  who.request("PATCH", savedPath(id), body) as Promise<Res>;
const del = (who: TestClient, id: string) => who.request("DELETE", savedPath(id)) as Promise<Res>;

/** Sam sends `name` (text) in his DM with Nova and saves it; the Saved file. */
async function savedText(name: string, content: string, who: TestClient = s.sam, dm = novaDm) {
  const { attachmentId } = await sendFile(who, dm, name, TEXT(content), "text/plain");
  return SavedFile.parse(await ok(save(who, attachmentId)));
}

const objectKeyOf = async (id: string) =>
  (await s.su.query("select object_key from app.saved_files where id = $1", [id])).rows[0]?.object_key as
    | string
    | undefined;

const auditOf = async (id: string, action?: string) =>
  (
    await s.su.query(
      `select action, metadata from app.audit_events where resource_id = $1 ${action ? "and action = $2" : ""} order by occurred_at, action desc`,
      action ? [id, action] : [id],
    )
  ).rows as Array<{ action: string; metadata: Json }>;

const eventsOn = async (streamId: string, savedFileId: string) =>
  (
    await s.su.query(
      "select type, payload from app.stream_events where stream_id = $1 and payload->>'savedFileId' = $2 order by seq",
      [streamId, savedFileId],
    )
  ).rows as Array<{ type: string; payload: Json }>;

describe("a Saved file's own actions (07.25-26 Task 1)", () => {
  it("Sam opens one Saved file and fetches its bytes through a no-store link; neither is audited", async () => {
    const saved = await savedText("open-me.txt", "hello saved");

    const one = SavedFile.parse(await ok(s.sam.request("GET", savedPath(saved.id)) as Promise<Res>));
    expect(one).toEqual(saved);

    const res = await rawGet(s.sam, savedPath(saved.id, "/link"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const link = (await res.json()) as Json;
    expect(Object.keys(link).sort()).toEqual(["expiresAt", "url"]);
    expect(new Date(link.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const bytes = await fetch(link.url as string);
    expect(bytes.status).toBe(200);
    expect(Buffer.from(await bytes.arrayBuffer()).toString("utf8")).toBe("hello saved");

    expect((await auditOf(saved.id)).map((r) => r.action)).toEqual(["file.saved"]);
  });

  it("rename to an existing name in the folder → 409 `saved_name_taken`, nothing changed; another name works", async () => {
    const a = await savedText("a.md", "# a");
    const b = await savedText("b.md", "# b");
    expect((await ok(patch(s.sam, a.id, { folder: "notes/" }))).folder).toBe("notes/");
    expect((await ok(patch(s.sam, b.id, { folder: "notes/" }))).folder).toBe("notes/");

    const taken = await patch(s.sam, b.id, { name: "a.md" });
    expect(taken.status).toBe(409);
    expect(taken.body?.error).toEqual({ code: "saved_name_taken", message: FILE_SENTENCES.saved_name_taken });
    const still = await ok(s.sam.request("GET", savedPath(b.id)) as Promise<Res>);
    expect(still).toMatchObject({ folder: "notes/", name: "b.md" });

    const renamed = SavedFile.parse(await ok(patch(s.sam, b.id, { name: "c.md" })));
    expect(renamed).toMatchObject({ folder: "notes/", name: "c.md", version: 1, sha256: b.sha256 });
    expect(new Date(renamed.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(b.updatedAt).getTime());
  });

  it("moving to `contracts/2026/` works; an invalid folder → 400 and nothing moves", async () => {
    const f = await savedText("terms.txt", "terms");
    const moved = await ok(patch(s.sam, f.id, { folder: "contracts/2026/" }));
    expect(moved).toMatchObject({ folder: "contracts/2026/", name: "terms.txt" });
    for (const folder of ["../x/", "x", "/abs/"]) {
      expect((await patch(s.sam, f.id, { folder })).status).toBe(400);
    }
    expect((await patch(s.sam, f.id, {})).status).toBe(400);
    expect(await ok(s.sam.request("GET", savedPath(f.id)) as Promise<Res>)).toMatchObject({
      folder: "contracts/2026/",
    });
  });

  it("audit file.renamed / file.moved / file.deleted carry ids and size only; a rename that changes the folder writes both", async () => {
    const f = await savedText("audit-actions.txt", "abc");
    await ok(patch(s.sam, f.id, { name: "renamed.txt" }));
    await ok(patch(s.sam, f.id, { folder: "moved/" }));
    await ok(patch(s.sam, f.id, { name: "both.txt", folder: "both/" }));
    // The same place again changes nothing and records nothing.
    await ok(patch(s.sam, f.id, { name: "both.txt", folder: "both/" }));
    expect((await del(s.sam, f.id)).status).toBe(204);

    const rows = await auditOf(f.id);
    expect(rows.map((r) => r.action)).toEqual([
      "file.saved",
      "file.renamed",
      "file.moved",
      "file.renamed",
      "file.moved",
      "file.deleted",
    ]);
    for (const r of rows.filter((r) => r.action === "file.renamed" || r.action === "file.moved")) {
      expect(r.metadata).toEqual({ savedFileId: f.id });
    }
    expect(rows.at(-1)?.metadata).toEqual({ savedFileId: f.id, size: 3 });
  });

  it("delete removes the row and then the object", async () => {
    const f = await savedText("delete-me.txt", "bye");
    const key = await objectKeyOf(f.id);
    expect(key).toBe(savedKey(f.id));
    expect(await objectBytes(key!)).not.toBeNull();

    const res = await del(s.sam, f.id);
    expect(res.status).toBe(204);
    expect((await list(s.sam)).map((x) => x.id)).not.toContain(f.id);
    expect(await objectKeyOf(f.id)).toBeUndefined();
    expect(await objectBytes(key!)).toBeNull();
    expect((await s.sam.request("GET", savedPath(f.id))).status).toBe(404);
    expect((await del(s.sam, f.id)).status).toBe(404);
  });

  it("events saved_file.updated and saved_file.deleted reach only the owner's stream", async () => {
    const f = await savedText("events.txt", "e");
    await ok(patch(s.sam, f.id, { name: "events-2.txt" }));
    expect((await del(s.sam, f.id)).status).toBe(204);

    expect(await eventsOn(`user:${s.samId}`, f.id)).toEqual([
      { type: "saved_file.created", payload: { savedFileId: f.id } },
      { type: "saved_file.updated", payload: { savedFileId: f.id } },
      { type: "saved_file.deleted", payload: { savedFileId: f.id } },
    ]);
    for (const stream of [`user:${s.alexId}`, `user:${s.victorId}`, `org:${s.orgA}`]) {
      expect(await eventsOn(stream, f.id)).toEqual([]);
    }
  });

  it("Ana, the admin and another organization get 404 on every route of Sam's file; a random id → 404", async () => {
    const f = await savedText("only-sam.txt", "mine");
    for (const who of [s.alex, s.victor, s.eve]) {
      for (const r of [
        await who.request("GET", savedPath(f.id)),
        await who.request("GET", savedPath(f.id, "/link")),
        await patch(who, f.id, { name: "stolen.txt" }),
        await del(who, f.id),
      ]) {
        expect(r.status).toBe(404);
        expect(r.body?.error).toEqual({ code: "file_not_found", message: FILE_SENTENCES.file_not_found });
      }
    }
    const random = randomUUID();
    expect((await s.sam.request("GET", savedPath(random))).status).toBe(404);
    expect((await s.sam.request("GET", savedPath(random, "/link"))).status).toBe(404);
    expect((await patch(s.sam, random, { name: "x.txt" })).status).toBe(404);
    expect((await del(s.sam, random)).status).toBe(404);

    // Untouched.
    expect(await ok(s.sam.request("GET", savedPath(f.id)) as Promise<Res>)).toMatchObject({
      name: "only-sam.txt",
      folder: "",
    });
    expect(await objectBytes((await objectKeyOf(f.id))!)).not.toBeNull();
  });
});

describe("the files module mounts its groups (07.25-14 Task 3)", () => {
  it("the module is registered and its Saved routes answer, while the uploads, preview and copy groups hold no route yet", async () => {
    expect(s.stack.built.moduleNames).toContain("files");
    expect((await s.sam.request("GET", "/api/v1/me/saved-files")).status).toBe(200);
    // Plans 27 and 28 fill these groups; until then nothing answers on their paths.
    expect((await s.sam.request("GET", `/api/v1/agents/${novaId}/files/uploads`)).status).toBe(404);
    expect(
      (await s.sam.request("POST", "/api/v1/files/send-to-chat", { conversationId: novaDm })).status,
    ).toBe(404);
    expect((await s.sam.request("POST", "/api/v1/files/preview-token", {})).status).toBe(404);
  });

  it("each group's registrar takes (app, ctx: FilesRouteCtx) and registers nothing yet", async () => {
    const app: App = Fastify().withTypeProvider<ZodTypeProvider>();
    const routes: string[] = [];
    app.addHook("onRoute", (r) => {
      routes.push(`${String(r.method)} ${r.url}`);
    });
    const ctx = {} as FilesRouteCtx; // the empty groups read nothing from it
    for (const register of [registerUploadsRoutes, registerPreviewRoutes, registerCopyRoutes]) {
      register(app, ctx);
    }
    await app.ready();
    expect(routes).toEqual([]);
    await app.close();
  });
});
