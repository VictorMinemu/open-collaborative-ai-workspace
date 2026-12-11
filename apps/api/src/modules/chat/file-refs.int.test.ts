import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, TEST_BUCKET, type TestStorage, uploadAttachment } from "../../testing-storage";
import { s3Client } from "../artifact";

/**
 * 07.25-29 (AGS3-06, AGS3-08; D-19, D-20, D-30, D-44): asking an agent about a file. A question carries one file
 * reference; the server turns it into something the asked bot reads with its own decided tools (a server-side copy
 * attached to the question for chat and Saved files, a sandbox or memory locator otherwise), records it once per
 * message (`message_file_refs`), names it to the bot on the turn (`aboutFile`, never the content), and shows each
 * viewer their own view of it. Real PostgreSQL + Redis + Garage + the fake sandboxd, mock model.
 *
 * Cast: Sam (the stack's `sam`) owns the personal bot Nova (and so configures its sandbox); Ana (the stack's `alex`
 * client) is a member of the same organization; Víctor (admin) configures the team bots Scout and Echo; Eve (the
 * stack's `eve`) is organization B's admin, standing in for the plan's "Mia (Globex)".
 */

let storage: TestStorage;
let s: SandboxStack;
let s3: S3Client;
let nova: string;
let novaDm: string;

/** A PDF whose text carries a marker that must never reach a turn. */
const MARKER = "CLAUSE-FOUR-MARKER-7f3a";
const PDF = Buffer.from(
  `%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Note (${MARKER}) >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
  "latin1",
);

/** `who` uploads `name` into `conversationId` and sends it with a message; the attachment and message ids. */
async function sendFile(who: TestClient, conversationId: string, name: string, bytes: Buffer = PDF) {
  const attachmentId = await uploadAttachment(who, conversationId, { name, type: "application/pdf", bytes });
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  return { attachmentId, messageId: msg.id as string };
}

/** `who` saves `attachmentId` to their Saved files; the Saved file's id. */
const saveFile = async (who: TestClient, attachmentId: string) =>
  (await ok(who.request("POST", "/api/v1/me/saved-files", { attachmentId }) as Promise<Res>)).id as string;

/** The delivered `agent.mention.v1` payloads for `messageId`, by agent id. */
async function eventsFor(messageId: string): Promise<Map<string, Json>> {
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgA}`, messageId],
    )
  ).rows as { payload: Json }[];
  return new Map(rows.map((r) => [r.payload.agent.id as string, r.payload]));
}

/** The `message_file_refs` rows of `messageId` (superuser read). */
async function refRows(messageId: string): Promise<Json[]> {
  return (
    await s.su.query(
      `select root, attachment_id, saved_file_id, agent_id, path, memory_file_id, memory_scope_id, name, created_by
         from app.message_file_refs where message_id = $1`,
      [messageId],
    )
  ).rows as Json[];
}

/** Every attachment row of `conversationId` (superuser read). */
async function attachmentRows(conversationId: string): Promise<Json[]> {
  return (
    await s.su.query(
      "select id, message_id, filename, status, copied_from_kind from app.attachments where conversation_id = $1 order by created_at",
      [conversationId],
    )
  ).rows as Json[];
}

/** Every object under a conversation's prefix. */
async function convObjects(conversationId: string): Promise<string[]> {
  const res = await s3.send(
    new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: `org/${s.orgA}/conv/${conversationId}/` }),
  );
  return (res.Contents ?? []).map((o) => o.Key!).sort();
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
  const n = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  nova = n.agent.id as string;
  novaDm = n.dmId as string;
}, 240_000);

afterAll(async () => {
  s3?.destroy();
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("Ask about a file in a new chat (07.25-29 tracer)", () => {
  it("Sam asks Nova about a Saved file: a new agent chat is created with the question, the Saved file is copied as an attachment of that message, one message_file_refs row exists, and Nova's mention event carries aboutFile { root: 'saved', name, attachmentId }", async () => {
    const { attachmentId: original } = await sendFile(s.sam, novaDm, "contract.pdf");
    const savedFileId = await saveFile(s.sam, original);

    const created = await ok(
      s.sam.request("POST", `/api/v1/agents/${nova}/chats`, {
        body: "What does clause 4 say?",
        fileRef: { root: "saved", savedFileId },
      }) as Promise<Res>,
    );
    const chatId = created.chat.id as string;
    const message = created.message as Json;
    expect(message.body).toBe("What does clause 4 say?");

    // The question carries one attachment: the server's copy of the Saved file, linked to it.
    expect((message.attachments as Json[]).map((a) => a.filename)).toEqual(["contract.pdf"]);
    const copyId = (message.attachments as Json[])[0]!.id as string;
    expect(copyId).not.toBe(original);
    const rows = await attachmentRows(chatId);
    expect(rows).toEqual([
      {
        id: copyId,
        message_id: message.id,
        filename: "contract.pdf",
        status: "ready",
        copied_from_kind: "saved",
      },
    ]);

    // Exactly one reference row, pointing at the Saved file and the copy the bot reads.
    expect(await refRows(message.id as string)).toEqual([
      {
        root: "saved",
        attachment_id: copyId,
        saved_file_id: savedFileId,
        agent_id: null,
        path: null,
        memory_file_id: null,
        memory_scope_id: null,
        name: "contract.pdf",
        created_by: s.samId,
      },
    ]);

    // Nova is told which file the question is about, and lists the copy as a file it reads with its own tool.
    const ev = (await eventsFor(message.id as string)).get(nova);
    if (!ev) throw new Error("Nova got no turn for the question");
    expect(ev.aboutFile).toEqual({ root: "saved", name: "contract.pdf", attachmentId: copyId });
    expect((ev.turn.attachments as Json[]).map((a) => [a.id, a.access])).toEqual([[copyId, "read"]]);
    // Never the content: the file's bytes are nowhere in the event.
    expect(JSON.stringify(ev)).not.toContain(MARKER);
  });

  it("deleting the Saved file afterwards leaves the copy readable in the chat", async () => {
    const { attachmentId: original } = await sendFile(s.sam, novaDm, "terms.pdf");
    const savedFileId = await saveFile(s.sam, original);
    const created = await ok(
      s.sam.request("POST", `/api/v1/agents/${nova}/chats`, {
        body: "Summarise these terms",
        fileRef: { root: "saved", savedFileId },
      }) as Promise<Res>,
    );
    const copyId = (created.message.attachments as Json[])[0]!.id as string;

    // The Saved file goes (row and object), as its owner's delete does.
    const saved = (
      await s.su.query("delete from app.saved_files where id = $1 returning object_key", [savedFileId])
    ).rows[0] as Json;
    await s3.send(new DeleteObjectCommand({ Bucket: TEST_BUCKET, Key: saved.object_key as string }));

    const refs = s.stack.built.core.fileRefs!;
    const read = await refs.readBytes(
      { organizationId: s.orgA, userId: s.samId },
      { root: "attachment", attachmentId: copyId },
      { maxBytes: 1024 * 1024 },
    );
    if (!read || read === "too_large") throw new Error(`expected the copy's bytes, got ${String(read)}`);
    expect(read.bytes.equals(PDF)).toBe(true);
  });
});

// Keep helpers referenced while later tasks add their cases.
void randomUUID;
void convObjects;
