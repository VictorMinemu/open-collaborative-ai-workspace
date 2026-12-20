import { randomUUID } from "node:crypto";
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { FILE_SENTENCES, SendToChatResponse } from "@ocw/contracts";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, TEST_BUCKET, type TestStorage, uploadAttachment } from "../../testing-storage";
import {
  attachmentKey,
  createAttachmentSweeper,
  createObjectStorage,
  type ObjectStorage,
  s3Client,
} from "../artifact";

/**
 * 07.25-28 Task 2 (AGS3-07, AGS3-08; D-03, D-33, D-44; UI-SPEC R18, § 11.8): Send to a chat. `POST /files/send-to-chat
 * { ref, conversationId }` copies an attachment or a Saved file the viewer can read, server-side, into a conversation
 * they can post in, as a ready, unsent attachment of their next message (swept after 24 h if never sent). Memory and
 * sandbox files are refused (422 `copy_not_supported`); a target the viewer cannot post in answers 404 (an archived one
 * 410, like the message route); a file they cannot read answers 404 `file_not_found`, like a missing one. Real
 * PostgreSQL + Redis + Garage.
 *
 * Cast: Sam (the stack's `sam`) owns the personal agent Nova and the channel #deals; Ana (the stack's `alex` client) is
 * another member with her own personal agent; Víctor is the organization's admin; Eve (the stack's `eve`, organization
 * B) stands in for "Mia (Globex)".
 */

let storage: TestStorage;
let s: SandboxStack;
let s3: S3Client;
let objects: ObjectStorage;
let novaId: string;
let novaDm: string;
let anaDm: string;
let deals: string;

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "latin1");
const NOTES = Buffer.from("# Notes\n\n- call the supplier\n", "utf8");

/** `who` uploads `name` into `conversationId` and sends it with a message; the attachment and message ids. */
async function sendFile(
  who: TestClient,
  conversationId: string,
  name: string,
  file: { type: string; bytes: Buffer } = { type: "application/pdf", bytes: PDF },
) {
  // Each source must be posted before the next one can become a copy or a deletion target.
  if (conversationId === novaDm || conversationId === anaDm)
    await finishFixtureTurns(s.stack, s.su, conversationId);
  const attachmentId = await uploadAttachment(who, conversationId, { name, ...file });
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  return { attachmentId, messageId: msg.id as string };
}

type Ref =
  | { root: "attachment"; attachmentId: string }
  | { root: "saved"; savedFileId: string }
  | { root: "memory"; fileId: string }
  | { root: "sandbox"; agentId: string; path: string };

const send = (who: TestClient, ref: Ref, conversationId: string) =>
  who.request("POST", "/api/v1/files/send-to-chat", { ref, conversationId }) as Promise<Res>;
const sent = async (who: TestClient, ref: Ref, conversationId: string) =>
  SendToChatResponse.parse(await ok(send(who, ref, conversationId))).attachment;

const channel = async (who: TestClient, prefix: string, visibility: "public" | "private" = "public") =>
  (
    await ok(
      who.request("POST", "/api/v1/channels", {
        name: `${prefix}-${randomUUID().slice(0, 6)}`,
        visibility,
      }) as Promise<Res>,
    )
  ).id as string;

const rowOf = async (id: string) =>
  (
    await s.su.query(
      "select conversation_id, uploader_id, message_id, status, copied_from_kind, purged_at, has_renditions from app.attachments where id = $1",
      [id],
    )
  ).rows[0] as Json | undefined;

const attachmentCount = async (conversationId: string) =>
  (
    await s.su.query("select count(*)::int as n from app.attachments where conversation_id = $1", [
      conversationId,
    ])
  ).rows[0].n as number;

async function objectKeysIn(conversationId: string): Promise<string[]> {
  const res = await s3.send(
    new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: `org/${s.orgA}/conv/${conversationId}/` }),
  );
  return (res.Contents ?? []).map((o) => o.Key!).sort();
}

async function objectBytes(key: string): Promise<Buffer | null> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  } catch {
    return null;
  }
}

/** The 404 `file_not_found` answer, with the § 12 sentence. */
function expectFileNotFound(r: Res) {
  expect(r.status).toBe(404);
  expect(r.body?.error).toEqual({ code: "file_not_found", message: FILE_SENTENCES.file_not_found });
}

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
  objects = createObjectStorage(s.stack.env, createEnvFileSecretStore(storage.env))!;
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  anaDm = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).dmId as string;
  deals = await channel(s.sam, "deals");
}, 240_000);

afterAll(async () => {
  s3?.destroy();
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("Send to a chat (07.25-28 Task 2)", () => {
  it("an attachment or a Saved file is copied into a conversation the viewer can post in, then sent like any upload", async () => {
    const offer = await sendFile(s.sam, novaDm, "offer.pdf");
    const copy = await sent(s.sam, { root: "attachment", attachmentId: offer.attachmentId }, deals);
    expect(copy).toMatchObject({
      conversationId: deals,
      messageId: null,
      filename: "offer.pdf",
      size: PDF.length,
      status: "ready",
    });
    expect(copy.id).not.toBe(offer.attachmentId);
    expect(await rowOf(copy.id)).toMatchObject({
      conversation_id: deals,
      uploader_id: s.samId,
      message_id: null,
      status: "ready",
      copied_from_kind: "attachment",
    });
    expect((await objectBytes(attachmentKey(s.orgA, deals, copy.id, "original")))?.equals(PDF)).toBe(true);

    // A Saved file.
    const notes = await sendFile(s.sam, novaDm, "notes.md", { type: "text/markdown", bytes: NOTES });
    const saved = await ok(
      s.sam.request("POST", "/api/v1/me/saved-files", { attachmentId: notes.attachmentId }) as Promise<Res>,
    );
    const savedCopy = await sent(s.sam, { root: "saved", savedFileId: saved.id as string }, deals);
    expect(savedCopy).toMatchObject({ conversationId: deals, messageId: null, filename: "notes.md" });
    expect(await rowOf(savedCopy.id)).toMatchObject({ uploader_id: s.samId, copied_from_kind: "saved" });
    expect((await objectBytes(attachmentKey(s.orgA, deals, savedCopy.id, "original")))?.equals(NOTES)).toBe(
      true,
    );

    // Sam sends both with his next message in #deals: linked like any upload, shown on the message.
    const msg = await ok(
      s.sam.request("POST", `/api/v1/conversations/${deals}/messages`, {
        body: "for the deal",
        attachmentIds: [copy.id, savedCopy.id],
      }) as Promise<Res>,
    );
    expect((msg.attachments as Json[]).map((a) => a.id).sort()).toEqual([copy.id, savedCopy.id].sort());
    expect((await rowOf(copy.id))?.message_id).toBe(msg.id);
    expect((await rowOf(savedCopy.id))?.message_id).toBe(msg.id);
  });

  it("an image keeps its preview in the copy (its renditions are copied with it)", async () => {
    const png = await sharp({
      create: { width: 24, height: 16, channels: 3, background: { r: 200, g: 40, b: 40 } },
    })
      .png()
      .toBuffer();
    const pic = await sendFile(s.sam, novaDm, "chart.png", { type: "image/png", bytes: png });
    const copy = await sent(s.sam, { root: "attachment", attachmentId: pic.attachmentId }, deals);
    expect(copy).toMatchObject({ isImage: true, width: 24, height: 16 });
    expect(copy.previewUrl).toBe(`/api/v1/attachments/${copy.id}/preview`);
    for (const part of ["thumb.webp", "large.webp"] as const) {
      expect(await objectBytes(attachmentKey(s.orgA, deals, copy.id, part))).not.toBeNull();
    }
  });

  it("a conversation the viewer cannot post in → 404; an archived one → 410 channel_archived; nothing written", async () => {
    const offer = await sendFile(s.sam, novaDm, "nowhere.pdf");
    const ref: Ref = { root: "attachment", attachmentId: offer.attachmentId };
    const vault = await channel(s.victor, "vault", "private"); // Sam is not a member: hidden
    const board = await channel(s.victor, "news"); // public, Sam has not joined: readable, not postable
    expect((await s.sam.request("GET", `/api/v1/channels/${board}`)).status).toBe(200);
    const closed = await channel(s.sam, "closed");
    await ok(s.sam.request("POST", `/api/v1/channels/${closed}/archive`) as Promise<Res>);
    const anaChat = anaDm; // another person's DM with their agent

    for (const target of [vault, board, anaChat, randomUUID()]) {
      const r = await send(s.sam, ref, target);
      expect(r.status).toBe(404);
      expect(codeOf(r)).not.toBe("file_not_found");
    }
    const r = await send(s.sam, ref, closed);
    expect(r.status).toBe(410);
    expect(codeOf(r)).toBe("channel_archived");

    for (const target of [vault, board, closed]) {
      expect(await attachmentCount(target)).toBe(0);
      expect(await objectKeysIn(target)).toEqual([]);
    }
  });

  it("a person denied file uploads there cannot add a file by copying it either (403, nothing written)", async () => {
    const offer = await sendFile(s.sam, novaDm, "denied.pdf");
    const target = await channel(s.sam, "no-files");
    const ruleId = randomUUID();
    await s.su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, 'attachment.upload', 'deny')`,
      [ruleId, s.orgA, s.samId],
    );
    try {
      const r = await send(s.sam, { root: "attachment", attachmentId: offer.attachmentId }, target);
      expect(r.status).toBe(403);
      expect(await attachmentCount(target)).toBe(0);
      expect(await objectKeysIn(target)).toEqual([]);
    } finally {
      await s.su.query("delete from app.permission_rules where id = $1", [ruleId]);
    }
  });

  it("sandbox and memory refs → 422 copy_not_supported (D-44), nothing written", async () => {
    const before = await attachmentCount(deals);
    for (const ref of [
      { root: "sandbox", agentId: novaId, path: "reports/q3.md" },
      { root: "memory", fileId: randomUUID() },
    ] as Ref[]) {
      const r = await send(s.sam, ref, deals);
      expect(r.status).toBe(422);
      expect(r.body?.error).toEqual({
        code: "copy_not_supported",
        message: FILE_SENTENCES.copy_not_supported,
      });
    }
    expect(await attachmentCount(deals)).toBe(before);
  });

  it("an unsent copy already in that conversation is returned as is; a sent file of that conversation is copied anew", async () => {
    const offer = await sendFile(s.sam, novaDm, "twice.pdf");
    const first = await sent(s.sam, { root: "attachment", attachmentId: offer.attachmentId }, deals);
    const before = await attachmentCount(deals);
    // Sending that unsent copy to the same chat again (a second click) hands back the same attachment.
    const again = await sent(s.sam, { root: "attachment", attachmentId: first.id }, deals);
    expect(again.id).toBe(first.id);
    expect(await attachmentCount(deals)).toBe(before);

    // A file already sent in #deals cannot join another message itself: re-sending it there makes a copy.
    const posted = await sendFile(s.sam, deals, "deck.pdf");
    const fresh = await sent(s.sam, { root: "attachment", attachmentId: posted.attachmentId }, deals);
    expect(fresh.id).not.toBe(posted.attachmentId);
    expect(fresh).toMatchObject({ conversationId: deals, messageId: null, filename: "deck.pdf" });
    await ok(
      s.sam.request("POST", `/api/v1/conversations/${deals}/messages`, {
        body: "the deck again",
        attachmentIds: [fresh.id],
      }) as Promise<Res>,
    );
  });

  it("a file the viewer cannot read → 404 file_not_found, identical to a missing one", async () => {
    const anaFile = await sendFile(s.alex, anaDm, "ana-private.pdf");
    const anaNotes = await sendFile(s.alex, anaDm, "ana-notes.md", { type: "text/markdown", bytes: NOTES });
    const anaSaved = await ok(
      s.alex.request("POST", "/api/v1/me/saved-files", {
        attachmentId: anaNotes.attachmentId,
      }) as Promise<Res>,
    );
    const before = await attachmentCount(deals);
    expectFileNotFound(await send(s.sam, { root: "attachment", attachmentId: anaFile.attachmentId }, deals));
    expectFileNotFound(await send(s.sam, { root: "saved", savedFileId: anaSaved.id as string }, deals));
    expectFileNotFound(await send(s.sam, { root: "attachment", attachmentId: randomUUID() }, deals));
    expectFileNotFound(await send(s.sam, { root: "saved", savedFileId: randomUUID() }, deals));
    // A deleted message's file is gone for everyone.
    const gone = await sendFile(s.sam, novaDm, "gone.pdf");
    await ok(s.sam.request("DELETE", `/api/v1/messages/${gone.messageId}`) as Promise<Res>);
    expectFileNotFound(await send(s.sam, { root: "attachment", attachmentId: gone.attachmentId }, deals));
    expect(await attachmentCount(deals)).toBe(before);
  });

  it("cross-tenant: 404 both ways, nothing written", async () => {
    const offer = await sendFile(s.sam, novaDm, "tenant.pdf");
    const miaChannel = await channel(s.eve, "globex");
    expectFileNotFound(
      await send(s.eve, { root: "attachment", attachmentId: offer.attachmentId }, miaChannel),
    );
    const r = await send(s.sam, { root: "attachment", attachmentId: offer.attachmentId }, miaChannel);
    expect(r.status).toBe(404);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.attachments where conversation_id = $1", [
          miaChannel,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("a copy never sent is swept after 24 h (draft mode)", async () => {
    const offer = await sendFile(s.sam, novaDm, "forgotten.pdf");
    const copy = await sent(s.sam, { root: "attachment", attachmentId: offer.attachmentId }, deals);
    const key = attachmentKey(s.orgA, deals, copy.id, "original");
    const sweeper = createAttachmentSweeper(s.stack.built.core, objects);
    await sweeper.runOnce();
    expect((await rowOf(copy.id))?.purged_at).toBeNull();

    await s.su.query("update app.attachments set created_at = now() - interval '25 hours' where id = $1", [
      copy.id,
    ]);
    await sweeper.runOnce();
    expect((await rowOf(copy.id))?.purged_at).not.toBeNull();
    expect(await objectBytes(key)).toBeNull();
    // The file it was copied from is untouched.
    expect(
      (await objectBytes(attachmentKey(s.orgA, novaDm, offer.attachmentId, "original")))?.equals(PDF),
    ).toBe(true);
    // And once swept it can no longer be sent.
    const r = await s.sam.request("POST", `/api/v1/conversations/${deals}/messages`, {
      body: "too late",
      attachmentIds: [copy.id],
    });
    expect(r.status).toBe(409);
  });
});
