import { randomUUID } from "node:crypto";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Tx } from "@ocw/db";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import {
  type AttachmentRow,
  attachmentRowsByIds,
  createCopiedAttachment,
  linkAttachments,
  linkCopiedAttachment,
  purgeAttachment,
} from "./index";
import { ATTACHMENT_PARTS, attachmentKey, createObjectStorage, type ObjectStorage } from "./storage";
import { createAttachmentSweeper, sweepDueAttachment } from "./sweeper";

/**
 * 07.25-17 (D-05, D-30, D-33, D-44; AGS3-02, AGS3-06): server-side copies of an attachment into another conversation
 * (what Send to a chat and Ask use), linking a copy to a message, and the sweep of copies nobody sent. Real PostgreSQL
 * + Redis + Garage (testcontainers).
 */

let storage: TestStorage;
let stack: TestStack;
let su: pg.Client;
let s3: S3Client;
let objects: ObjectStorage;
let admin: TestClient;
let sam: TestClient;
let orgId: string;
let samId: string;
/** The organization's public channel (Sam reads and posts there). */
let general: string;
/** Sam's DM with his personal bot Nova. */
let novaDm: string;

const CELL_TOKEN = "ocw-test-cell-token-copies-0123456789abcdef";
const HOUR = 3_600_000;
const later = (ms: number) => () => new Date(Date.now() + ms);

/** A tiny but real PDF (sniffed as application/pdf). */
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function invite(email: string, name: string): Promise<TestClient> {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "standard" }));
  const client = new TestClient(stack.baseUrl);
  await ok(
    client.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "a-long-password-1" }),
  );
  return client;
}

const asSam = <T>(fn: (tx: Tx) => Promise<T>) =>
  stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, fn);

const rowOf = async (id: string): Promise<AttachmentRow> => {
  const [row] = await asSam((tx) => attachmentRowsByIds(tx, [id]));
  if (!row) throw new Error(`attachment ${id} not visible`);
  return row;
};

const dbRow = async (id: string): Promise<Json | undefined> =>
  (await su.query("select * from app.attachments where id = $1", [id])).rows[0];

async function objectBytes(key: string): Promise<Buffer | null> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: "ocw-attachments", Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  } catch {
    return null;
  }
}

/** The download route as Sam asks for it, followed to the bytes (null when the route hides the file). */
async function downloadAs(client: TestClient, attachmentId: string): Promise<Buffer | null> {
  const res = await fetch(`${stack.baseUrl}/api/v1/attachments/${attachmentId}/download`, {
    redirect: "manual",
    headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader },
  });
  if (res.status !== 302) return null;
  const file = await fetch(res.headers.get("location")!);
  return Buffer.from(await file.arrayBuffer());
}

/** What the files module hands `createCopiedAttachment` for an attachment it already decided the viewer may read. */
function sourceOf(row: AttachmentRow) {
  return {
    objectKey: attachmentKey(row.organizationId, row.conversationId, row.id, "original"),
    filename: row.filename,
    contentType: row.contentType ?? row.declaredType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256 ?? "",
    hasRenditions: row.hasRenditions,
    width: row.width,
    height: row.height,
    largeBytes: row.largeBytes,
    sourceAttachment: { conversationId: row.conversationId, attachmentId: row.id },
  };
}

/** Sam's copy of `row` into `conversationId` (draft mode: no caller transaction). */
async function copyInto(conversationId: string, row: AttachmentRow) {
  return createCopiedAttachment({
    db: stack.built.core.db,
    storage: objects,
    organizationId: orgId,
    conversationId,
    uploadedBy: samId,
    source: sourceOf(row),
    copiedFromKind: "attachment",
  });
}

/** Sam uploads `name` into his DM with Nova and sends it there; returns the attachment row and the message id. */
async function sentInDm(name = `offer-${randomUUID().slice(0, 6)}.pdf`, bytes: Uint8Array = PDF) {
  const id = await uploadAttachment(sam, novaDm, { name, type: "application/pdf", bytes });
  const msg = await ok(
    sam.request("POST", `/api/v1/conversations/${novaDm}/messages`, {
      body: "the offer",
      attachmentIds: [id],
    }),
  );
  return { row: await rowOf(id), messageId: msg.id as string };
}

const postIn = async (conversationId: string, body = "here") =>
  (await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }))).id as string;

const sweep = (ms: number) =>
  createAttachmentSweeper(stack.built.core, objects, { now: later(ms) }).runOnce();

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({
    env: { ...storage.env, OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  objects = createObjectStorage(stack.env, createEnvFileSecretStore(storage.env))!;
  s3 = new S3Client({
    endpoint: storage.endpoint,
    region: "garage",
    forcePathStyle: true,
    credentials: {
      accessKeyId: storage.env.OCW_S3_ACCESS_KEY_ID!,
      secretAccessKey: storage.env.OCW_S3_SECRET_ACCESS_KEY!,
    },
  });
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  sam = await invite("sam@example.test", "Sam Lee");
  samId = (await ok(sam.request("GET", "/api/v1/me"))).user.id;
  general = (await ok(admin.request("GET", "/api/v1/channels"))).channels[0].id;
  const nova = await ok(sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  novaDm = nova.dmId as string;
}, 240_000);

afterAll(async () => {
  await su?.end();
  s3?.destroy();
  await stack?.stop();
  await storage?.stop();
});

describe("createCopiedAttachment: a copy of its own in another conversation (D-05, D-44)", () => {
  it("the copy is independent of its source: deleting and purging the source leaves the copy readable", async () => {
    const { row: source, messageId } = await sentInDm("offer.pdf");
    const { attachment: copy, objectKeys } = await copyInto(general, source);
    expect(copy).toMatchObject({
      conversationId: general,
      uploaderId: samId,
      filename: "offer.pdf",
      contentType: "application/pdf",
      sizeBytes: PDF.length,
      sha256: source.sha256,
      status: "ready",
      messageId: null,
      copiedFromKind: "attachment",
      hasRenditions: false,
    });
    expect(copy.id).not.toBe(source.id);
    expect(objectKeys).toEqual([attachmentKey(orgId, general, copy.id, "original")]);

    // The source message goes, then the source's objects.
    await ok(sam.request("DELETE", `/api/v1/messages/${messageId}`));
    expect(
      await stack.built.core.db.withTenant({ organizationId: orgId }, (tx) =>
        purgeAttachment(tx, objects, source),
      ),
    ).toBe(true);
    expect(await objectBytes(attachmentKey(orgId, novaDm, source.id, "original"))).toBeNull();

    // The copy still streams the same bytes (its uploader reads an unsent file) and keeps its kind.
    expect((await downloadAs(sam, copy.id))?.equals(PDF)).toBe(true);
    expect((await dbRow(copy.id))?.copied_from_kind).toBe("attachment");
  });

  it("an image's renditions are copied with it: the copy has a thumbnail of its own", async () => {
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#3a6" } })
      .png()
      .toBuffer();
    const id = await uploadAttachment(sam, novaDm, { name: "chart.png", type: "image/png", bytes: png });
    const source = await rowOf(id);
    expect(source.hasRenditions).toBe(true);
    const { attachment: copy, objectKeys } = await copyInto(general, source);
    expect(copy).toMatchObject({
      hasRenditions: true,
      width: 64,
      height: 48,
      largeBytes: source.largeBytes,
    });
    expect(objectKeys).toEqual(ATTACHMENT_PARTS.map((p) => attachmentKey(orgId, general, copy.id, p)));
    for (const part of ["thumb.webp", "large.webp"] as const) {
      expect(await objectBytes(attachmentKey(orgId, general, copy.id, part))).toEqual(
        await objectBytes(attachmentKey(orgId, novaDm, source.id, part)),
      );
    }
  });

  it("a source object key outside the organization is refused before any row or object is written", async () => {
    const { row } = await sentInDm();
    const name = `foreign-${randomUUID().slice(0, 6)}.pdf`;
    const foreign = {
      ...sourceOf(row),
      filename: name,
      objectKey: attachmentKey(randomUUID(), randomUUID(), randomUUID(), "original"),
    };
    await expect(
      createCopiedAttachment({
        db: stack.built.core.db,
        storage: objects,
        organizationId: orgId,
        conversationId: general,
        uploadedBy: samId,
        source: foreign,
        copiedFromKind: "attachment",
      }),
    ).rejects.toThrow(/outside the organization/);
    expect(
      (await su.query("select count(*)::int as n from app.attachments where filename = $1", [name])).rows[0]
        .n,
    ).toBe(0);
  });

  it("a failed copy leaves a pending row (with its kind) that the existing pending sweep removes after 24 h", async () => {
    const { row } = await sentInDm();
    const name = `missing-${randomUUID().slice(0, 6)}.pdf`;
    const missing = {
      ...sourceOf(row),
      filename: name,
      objectKey: attachmentKey(orgId, novaDm, randomUUID(), "original"),
      hasRenditions: false,
    };
    await expect(
      createCopiedAttachment({
        db: stack.built.core.db,
        storage: objects,
        organizationId: orgId,
        conversationId: general,
        uploadedBy: samId,
        source: missing,
        copiedFromKind: "saved",
      }),
    ).rejects.toMatchObject({ name: "ObjectNotFoundError" });
    const left = (
      await su.query(
        "select id, status, copied_from_kind, purged_at from app.attachments where filename = $1",
        [name],
      )
    ).rows;
    expect(left).toEqual([expect.objectContaining({ status: "pending", copied_from_kind: "saved" })]);
    await sweep(25 * HOUR);
    expect((await dbRow(left[0].id))?.purged_at).not.toBeNull();
  });

  it("inside a caller's transaction that rolls back no row remains; the returned keys name the copied objects", async () => {
    const { row } = await sentInDm();
    let keys: string[] = [];
    let copyId = "";
    await expect(
      asSam(async (tx) => {
        const made = await createCopiedAttachment({
          db: stack.built.core.db,
          storage: objects,
          organizationId: orgId,
          conversationId: general,
          uploadedBy: samId,
          source: sourceOf(row),
          copiedFromKind: "attachment",
          tx,
        });
        keys = made.objectKeys;
        copyId = made.attachment.id;
        // Inside the transaction the row exists, ready, with its kind.
        expect(made.attachment).toMatchObject({ status: "ready", copiedFromKind: "attachment" });
        throw new Error("the caller's transaction fails");
      }),
    ).rejects.toThrow("the caller's transaction fails");
    expect(await dbRow(copyId)).toBeUndefined();
    expect(keys).toEqual([attachmentKey(orgId, general, copyId, "original")]);
    expect((await objectBytes(keys[0]!))?.equals(PDF)).toBe(true);
    await objects.remove(keys);
    expect(await objectBytes(keys[0]!)).toBeNull();
  });

  it("inside a caller's transaction that commits, the copy is ready and linkable to a message of that transaction", async () => {
    const { row } = await sentInDm();
    const messageId = await postIn(general);
    const copyId = await asSam(async (tx) => {
      const made = await createCopiedAttachment({
        db: stack.built.core.db,
        storage: objects,
        organizationId: orgId,
        conversationId: general,
        uploadedBy: samId,
        source: sourceOf(row),
        copiedFromKind: "attachment",
        tx,
      });
      await linkCopiedAttachment(tx, made.attachment.id, messageId);
      return made.attachment.id;
    });
    expect(await dbRow(copyId)).toMatchObject({ status: "ready", message_id: messageId });
  });
});

describe("linking: only a ready, unlinked, unpurged copy of the message's own conversation (D-30, D-33)", () => {
  const refused = (p: Promise<unknown>) =>
    expect(p).rejects.toMatchObject({ statusCode: 409, code: "attachment_not_linkable" });

  it("links a copy once; refuses it a second time", async () => {
    const { row } = await sentInDm();
    const { attachment: copy } = await copyInto(general, row);
    const first = await postIn(general);
    await asSam((tx) => linkCopiedAttachment(tx, copy.id, first));
    expect((await dbRow(copy.id))?.message_id).toBe(first);
    const second = await postIn(general);
    await refused(asSam((tx) => linkCopiedAttachment(tx, copy.id, second)));
    expect((await dbRow(copy.id))?.message_id).toBe(first);
  });

  it("refuses a browser upload, a purged copy and a copy of another conversation", async () => {
    const messageId = await postIn(general);
    const upload = await uploadAttachment(sam, general, {
      name: "plain.pdf",
      type: "application/pdf",
      bytes: PDF,
    });
    await refused(asSam((tx) => linkCopiedAttachment(tx, upload, messageId)));

    const { row } = await sentInDm();
    const { attachment: purged } = await copyInto(general, row);
    await stack.built.core.db.withTenant({ organizationId: orgId }, (tx) =>
      purgeAttachment(tx, objects, purged),
    );
    await refused(asSam((tx) => linkCopiedAttachment(tx, purged.id, messageId)));

    const { attachment: elsewhere } = await copyInto(novaDm, row);
    await refused(asSam((tx) => linkCopiedAttachment(tx, elsewhere.id, messageId)));
    for (const id of [upload, purged.id, elsewhere.id]) expect((await dbRow(id))?.message_id).toBeNull();
  });

  it("linkAttachments refuses a purged upload", async () => {
    const id = await uploadAttachment(sam, general, {
      name: "gone.pdf",
      type: "application/pdf",
      bytes: PDF,
    });
    await stack.built.core.db.withTenant({ organizationId: orgId }, async (tx) =>
      purgeAttachment(tx, objects, await rowOf(id)),
    );
    const messageId = await postIn(general);
    await refused(
      asSam((tx) =>
        linkAttachments(tx, { conversationId: general, messageId, uploaderId: samId, ids: [id] }),
      ),
    );
    expect((await dbRow(id))?.message_id).toBeNull();
  });

  it("a purged upload is refused when sent with a new message (the post route's linkable check)", async () => {
    const id = await uploadAttachment(sam, general, {
      name: "gone2.pdf",
      type: "application/pdf",
      bytes: PDF,
    });
    await stack.built.core.db.withTenant({ organizationId: orgId }, async (tx) =>
      purgeAttachment(tx, objects, await rowOf(id)),
    );
    const res = await sam.request("POST", `/api/v1/conversations/${general}/messages`, {
      body: "with a purged file",
      attachmentIds: [id],
    });
    expect(res.status).toBe(409);
    expect((await dbRow(id))?.message_id).toBeNull();
  });
});

describe("the sweep of copies nobody sent (D-33)", () => {
  it("a copy never linked is swept after 24 h: purged_at set and its objects gone", async () => {
    const { row } = await sentInDm();
    const { attachment: copy, objectKeys } = await copyInto(general, row);
    await sweep(HOUR);
    expect((await dbRow(copy.id))?.purged_at).toBeNull();
    await sweep(25 * HOUR);
    expect((await dbRow(copy.id))?.purged_at).not.toBeNull();
    for (const key of objectKeys) expect(await objectBytes(key)).toBeNull();
    // The source it was copied from is untouched.
    expect((await objectBytes(attachmentKey(orgId, novaDm, row.id, "original")))?.equals(PDF)).toBe(true);
  });

  it("a linked copy is never swept", async () => {
    const { row } = await sentInDm();
    const { attachment: copy } = await copyInto(general, row);
    const messageId = await postIn(general);
    await asSam((tx) => linkCopiedAttachment(tx, copy.id, messageId));
    await sweep(25 * HOUR);
    expect((await dbRow(copy.id))?.purged_at).toBeNull();
    expect((await objectBytes(attachmentKey(orgId, general, copy.id, "original")))?.equals(PDF)).toBe(true);
  });

  it("a copy linked after the sweep selected it is not purged", async () => {
    const { row } = await sentInDm();
    const { attachment: copy } = await copyInto(general, row);
    const at = new Date(Date.now() + 25 * HOUR);
    const due = (
      await su.query("select id, organization_id, conversation_id from app.due_attachment_sweeps(1000, $1)", [
        at.toISOString(),
      ])
    ).rows as Array<{ id: string; organization_id: string; conversation_id: string }>;
    const selected = due.find((d) => d.id === copy.id);
    expect(selected).toBeDefined();
    // The person presses Send between the selection and the per-row step.
    const messageId = await postIn(general);
    await asSam((tx) => linkCopiedAttachment(tx, copy.id, messageId));
    expect(await sweepDueAttachment(stack.built.core, objects, selected!, at)).toBe(false);
    expect((await dbRow(copy.id))?.purged_at).toBeNull();
    expect((await objectBytes(attachmentKey(orgId, general, copy.id, "original")))?.equals(PDF)).toBe(true);
  });

  it("a browser upload keeps today's rule: ready and unlinked stays; pending is swept after 24 h", async () => {
    const ready = await uploadAttachment(sam, general, {
      name: "kept.pdf",
      type: "application/pdf",
      bytes: PDF,
    });
    const pending = await uploadAttachment(
      sam,
      general,
      { name: "half.pdf", type: "application/pdf", bytes: PDF },
      { complete: false },
    );
    await sweep(25 * HOUR);
    expect(await dbRow(ready)).toMatchObject({ status: "ready", copied_from_kind: null, purged_at: null });
    expect((await objectBytes(attachmentKey(orgId, general, ready, "original")))?.equals(PDF)).toBe(true);
    expect((await dbRow(pending))?.purged_at).not.toBeNull();
    expect(await objectBytes(attachmentKey(orgId, general, pending, "original"))).toBeNull();
  });
});
