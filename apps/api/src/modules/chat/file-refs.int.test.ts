import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { FILE_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, TEST_BUCKET, type TestStorage, uploadAttachment } from "../../testing-storage";
import { s3Client } from "../artifact";
import { messageFileRefsFor } from "./file-refs";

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
  await finishFixtureTurns(s.stack, s.su, conversationId);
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

/** How many messages `conversationId` holds (superuser read). */
async function messageCount(conversationId: string): Promise<number> {
  return Number(
    (
      await s.su.query("select count(*)::int as n from app.messages where conversation_id = $1", [
        conversationId,
      ])
    ).rows[0].n,
  );
}

/** Every reference row of the organization (superuser read). */
async function allRefCount(): Promise<number> {
  return Number((await s.su.query("select count(*)::int as n from app.message_file_refs")).rows[0].n);
}

/** `who` asks in `conversationId` with a file reference (the raw response). */
const ask = async (
  who: TestClient,
  conversationId: string,
  body: string,
  fileRef: Json,
  extra: Json = {},
) => {
  await finishFixtureTurns(s.stack, s.su, conversationId);
  return who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
    body,
    fileRef,
    ...extra,
  }) as Promise<Res>;
};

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

/** `who`'s personal memory file with `agentId` at `path`: its id and scope id. */
async function memo(who: TestClient, agentId: string, path: string, content: string) {
  const scope = await ok(
    who.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId }) as Promise<Res>,
  );
  const file = await ok(
    who.request("POST", `/api/v1/memory/scopes/${scope.id}/files`, { path, content }) as Promise<Res>,
  );
  return { fileId: file.id as string, scopeId: scope.id as string };
}

/** A public channel Víctor creates; `members` join it. */
async function channel(name: string, members: TestClient[]): Promise<string> {
  const id = (await ok(s.victor.request("POST", "/api/v1/channels", { name }) as Promise<Res>)).id as string;
  for (const m of members) await ok(m.request("POST", `/api/v1/channels/${id}/join`) as Promise<Res>);
  return id;
}

/** `who`'s view of `messageId` in the first page of `conversationId`. */
async function listed(who: TestClient, conversationId: string, messageId: string): Promise<Json> {
  const page = await ok(
    who.request("GET", `/api/v1/conversations/${conversationId}/messages?limit=100`) as Promise<Res>,
  );
  const m = (page.messages as Json[]).find((x) => x.id === messageId);
  if (!m) throw new Error(`message ${messageId} not on the page`);
  return m;
}

/** The `message.created` payload of `messageId` on its conversation's stream (superuser read). */
async function createdFrame(conversationId: string, messageId: string): Promise<Json> {
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'message.created' and payload->'message'->>'id' = $2",
      [`conv:${conversationId}`, messageId],
    )
  ).rows as { payload: Json }[];
  expect(rows).toHaveLength(1);
  return rows[0]!.payload;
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

describe("Ask in an existing conversation: the other roots and the refusals (07.25-29)", () => {
  it("keeps a queued question's attachment reference until it runs as its author", async () => {
    const { attachmentId } = await sendFile(s.sam, novaDm, "schedule.pdf");
    const base = `/api/v1/conversations/${novaDm}`;
    const before = await attachmentRows(novaDm);
    const question = await ok(
      s.sam.request("POST", `${base}/messages`, {
        body: "Where does the schedule start?",
        fileRef: { root: "attachment", attachmentId },
      }) as Promise<Res>,
    );
    expect((await eventsFor(question.id)).size).toBe(0);
    const waiting = await ok(s.sam.request("GET", `${base}/bot-queue`) as Promise<Res>);
    expect(waiting.items).toContainEqual(
      expect.objectContaining({
        messageId: question.id,
        state: "queued",
        hasContext: true,
      }),
    );
    await finishFixtureTurns(s.stack, s.su, novaDm);
    const event = (await eventsFor(question.id)).get(nova);
    expect(event?.aboutFile).toEqual({ root: "attachment", name: "schedule.pdf", attachmentId });
    expect(event?.message.author.id).toBe(s.samId);
    expect(await attachmentRows(novaDm)).toEqual(before);
  });

  it("an attachment already in the chat is referenced without a copy", async () => {
    await finishFixtureTurns(s.stack, s.su, novaDm);
    const notes = Buffer.from("# Notes\n\nShip on Friday.\n");
    const attachmentId = await uploadAttachment(s.sam, novaDm, {
      name: "notes.md",
      type: "text/markdown",
      bytes: notes,
    });
    await ok(
      s.sam.request("POST", `/api/v1/conversations/${novaDm}/messages`, {
        body: "my notes",
        attachmentIds: [attachmentId],
      }) as Promise<Res>,
    );
    const before = await attachmentRows(novaDm);

    const message = await ok(ask(s.sam, novaDm, "When do we ship?", { root: "attachment", attachmentId }));
    expect(message.attachments ?? []).toEqual([]);
    expect(await attachmentRows(novaDm)).toEqual(before);
    expect(await refRows(message.id as string)).toEqual([
      expect.objectContaining({ root: "attachment", attachment_id: attachmentId, saved_file_id: null }),
    ]);
    const ev = (await eventsFor(message.id as string)).get(nova);
    expect(ev?.aboutFile).toEqual({ root: "attachment", name: "notes.md", attachmentId });
  });

  it("an attachment from Sam's channel, asked in his DM with Nova, becomes a copy linked to the question", async () => {
    const deals = await channel("deals", [s.sam]);
    const { attachmentId } = await sendFile(s.sam, deals, "offer.pdf");

    const message = await ok(ask(s.sam, novaDm, "Is this offer fair?", { root: "attachment", attachmentId }));
    const copy = (message.attachments as Json[])[0]!;
    expect(copy.id).not.toBe(attachmentId);
    expect(copy.filename).toBe("offer.pdf");
    expect((await attachmentRows(novaDm)).find((r) => r.id === copy.id)).toEqual({
      id: copy.id,
      message_id: message.id,
      filename: "offer.pdf",
      status: "ready",
      copied_from_kind: "attachment",
    });
    expect(await refRows(message.id as string)).toEqual([
      expect.objectContaining({ root: "attachment", attachment_id: copy.id }),
    ]);
    const ev = (await eventsFor(message.id as string)).get(nova);
    expect(ev?.aboutFile).toEqual({ root: "attachment", name: "offer.pdf", attachmentId: copy.id });
    expect(JSON.stringify(ev)).not.toContain(MARKER);
  });

  it("a sandbox ref → aboutFile { root: 'sandbox', path }, no copy; in a channel only the sandbox's own bot is told", async () => {
    await seed(nova, "reports/q3.md", "# Q3\n\nRevenue up.\n");
    const before = await attachmentRows(novaDm);
    const message = await ok(
      ask(s.sam, novaDm, "What does the Q3 report say?", {
        root: "sandbox",
        agentId: nova,
        path: "reports/q3.md",
      }),
    );
    expect(await attachmentRows(novaDm)).toEqual(before);
    expect(await refRows(message.id as string)).toEqual([
      expect.objectContaining({ root: "sandbox", agent_id: nova, path: "reports/q3.md", name: "q3.md" }),
    ]);
    const ev = (await eventsFor(message.id as string)).get(nova);
    expect(ev?.aboutFile).toEqual({ root: "sandbox", name: "q3.md", path: "reports/q3.md" });
    expect(JSON.stringify(ev)).not.toContain("Revenue up");

    // A channel where Víctor (who configures both team bots) asks Scout and Echo about a file in Scout's sandbox.
    const echo = await s.newBot("Echo");
    const ops = await channel("ops", [s.alex]);
    for (const id of [s.scoutId, echo.id]) {
      await ok(
        s.victor.request("POST", `/api/v1/channels/${ops}/members`, { kind: "agent", id }) as Promise<Res>,
      );
    }
    await seed(s.scoutId, "out/summary.md", "# Summary\n");
    const q = await ok(
      ask(s.victor, ops, "@scout @echo what is in this summary?", {
        root: "sandbox",
        agentId: s.scoutId,
        path: "out/summary.md",
      }),
    );
    const events = await eventsFor(q.id as string);
    expect([...events.keys()].sort()).toEqual([s.scoutId, echo.id].sort());
    expect(events.get(s.scoutId)?.aboutFile).toEqual({
      root: "sandbox",
      name: "summary.md",
      path: "out/summary.md",
    });
    expect(events.get(echo.id)).not.toHaveProperty("aboutFile");
  });

  it("a memory ref → { root: 'memory', scopeId, path }, no copy", async () => {
    const { fileId, scopeId } = await memo(s.sam, nova, "notes/plan.md", "# Plan\n\nship it\n");
    const before = await attachmentRows(novaDm);
    const message = await ok(ask(s.sam, novaDm, "Is my plan realistic?", { root: "memory", fileId }));
    expect(await attachmentRows(novaDm)).toEqual(before);
    expect(await refRows(message.id as string)).toEqual([
      expect.objectContaining({
        root: "memory",
        memory_file_id: fileId,
        memory_scope_id: scopeId,
        path: "notes/plan.md",
        name: "plan.md",
        attachment_id: null,
      }),
    ]);
    const ev = (await eventsFor(message.id as string)).get(nova);
    expect(ev?.aboutFile).toEqual({ root: "memory", name: "plan.md", scopeId, path: "notes/plan.md" });
    expect(JSON.stringify(ev)).not.toContain("ship it");
  });

  it("unreadable → 404 file_not_found, nothing posted", async () => {
    // Ana's own files, readable for her alone.
    const anaDm = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>))
      .dmId as string;
    const { attachmentId: anaPdf } = await sendFile(s.alex, anaDm, "ana.pdf");
    const anaSaved = await saveFile(s.alex, anaPdf);
    const samMemo = await memo(s.sam, nova, "notes/private.md", "# Sam only\n");
    await seed(s.scoutId, "notes/plan.md", "# Scout plan\n");

    const refused: [TestClient, string, Json][] = [
      [s.sam, novaDm, { root: "saved", savedFileId: anaSaved }],
      [s.sam, novaDm, { root: "attachment", attachmentId: anaPdf }],
      // A team bot Sam may not manage, with a file in its sandbox.
      [s.sam, novaDm, { root: "sandbox", agentId: s.scoutId, path: "notes/plan.md" }],
      [s.sam, novaDm, { root: "attachment", attachmentId: randomUUID() }],
      [s.sam, novaDm, { root: "saved", savedFileId: randomUUID() }],
      // And Sam's files are just as unreadable for Ana.
      [s.alex, anaDm, { root: "sandbox", agentId: nova, path: "reports/q3.md" }],
      [s.alex, anaDm, { root: "memory", fileId: samMemo.fileId }],
    ];
    for (const [who, conv, fileRef] of refused) {
      const counts = {
        messages: await messageCount(conv),
        attachments: (await attachmentRows(conv)).length,
        refs: await allRefCount(),
        objects: await convObjects(conv),
      };
      const res = await ask(who, conv, "What is this?", fileRef);
      expect(res.status, JSON.stringify(fileRef)).toBe(404);
      expect(codeOf(res)).toBe("file_not_found");
      expect(res.body?.error?.message).toBe(FILE_SENTENCES.file_not_found);
      expect({
        messages: await messageCount(conv),
        attachments: (await attachmentRows(conv)).length,
        refs: await allRefCount(),
        objects: await convObjects(conv),
      }).toEqual(counts);
    }

    // The new-chat route refuses the same way, and no chat is created.
    const chats = async () =>
      Number(
        (
          await s.su.query(
            "select count(*)::int as n from app.conversations where kind = 'agent_chat' and organization_id = $1",
            [s.orgA],
          )
        ).rows[0].n,
      );
    const before = await chats();
    const res = (await s.sam.request("POST", `/api/v1/agents/${nova}/chats`, {
      body: "What is this?",
      fileRef: { root: "saved", savedFileId: anaSaved },
    })) as Res;
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("file_not_found");
    expect(await chats()).toBe(before);
  });

  it("the per-message limit holds: 10 files plus a reference that needs a copy → 409 attachment_not_linkable, nothing posted, the copy's objects removed", async () => {
    const { attachmentId: original } = await sendFile(s.sam, novaDm, "quote.pdf");
    const savedFileId = await saveFile(s.sam, original);
    const uploads: string[] = [];
    for (let i = 0; i < 10; i++) {
      uploads.push(
        await uploadAttachment(s.sam, novaDm, { name: `f${i}.pdf`, type: "application/pdf", bytes: PDF }),
      );
    }
    const counts = {
      messages: await messageCount(novaDm),
      attachments: (await attachmentRows(novaDm)).length,
      refs: await allRefCount(),
      objects: await convObjects(novaDm),
    };
    const res = await ask(
      s.sam,
      novaDm,
      "All of these",
      { root: "saved", savedFileId },
      { attachmentIds: uploads },
    );
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe("attachment_not_linkable");
    expect({
      messages: await messageCount(novaDm),
      attachments: (await attachmentRows(novaDm)).length,
      refs: await allRefCount(),
      objects: await convObjects(novaDm),
    }).toEqual(counts);

    // Nine files and the reference fit.
    const fits = await ok(
      ask(
        s.sam,
        novaDm,
        "These nine",
        { root: "saved", savedFileId },
        { attachmentIds: uploads.slice(0, 9) },
      ),
    );
    expect((fits.attachments as Json[]).length).toBe(10);
  });

  it("cross-tenant: Eve's question in her own DM with an Acme attachment id → 404 file_not_found", async () => {
    const eveDm = (await ok(s.eve.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>))
      .dmId as string;
    const { attachmentId } = await sendFile(s.sam, novaDm, "acme.pdf");
    for (const fileRef of [
      { root: "attachment", attachmentId },
      { root: "sandbox", agentId: nova, path: "reports/q3.md" },
    ]) {
      const res = await ask(s.eve, eveDm, "What is this?", fileRef);
      expect(res.status).toBe(404);
      expect(codeOf(res)).toBe("file_not_found");
    }
  });
});

describe("Each viewer's own view of the reference (07.25-29)", () => {
  it("Sam sees his Saved file while it exists, then the copy; the POST answer and the thread read carry his view; the realtime frame carries none", async () => {
    const { attachmentId: original } = await sendFile(s.sam, novaDm, "brief.pdf");
    const savedFileId = await saveFile(s.sam, original);
    const posted = await ok(ask(s.sam, novaDm, "What is the brief about?", { root: "saved", savedFileId }));
    const copyId = (posted.attachments as Json[])[0]!.id as string;
    const savedView = {
      readable: true,
      root: "saved",
      name: "brief.pdf",
      ref: { root: "saved", savedFileId },
      agentId: null,
    };
    expect(posted.fileRef).toEqual(savedView);
    expect((await listed(s.sam, novaDm, posted.id as string)).fileRef).toEqual(savedView);
    const thread = await ok(s.sam.request("GET", `/api/v1/messages/${posted.id}/thread`) as Promise<Res>);
    expect(thread.root.fileRef).toEqual(savedView);
    // Realtime frames are the same for every reader: never a per-viewer reference.
    expect((await createdFrame(novaDm, posted.id as string)).message).not.toHaveProperty("fileRef");

    // Sam deletes the Saved file: the view falls back to the copy the question carries.
    await s.su.query("delete from app.saved_files where id = $1", [savedFileId]);
    expect((await listed(s.sam, novaDm, posted.id as string)).fileRef).toEqual({
      readable: true,
      root: "attachment",
      name: "brief.pdf",
      ref: { root: "attachment", attachmentId: copyId },
      agentId: null,
    });
    // A message without a reference carries none.
    const plain = await ok(
      s.sam.request("POST", `/api/v1/conversations/${novaDm}/messages`, { body: "thanks" }) as Promise<Res>,
    );
    expect(plain).not.toHaveProperty("fileRef");
    expect(await listed(s.sam, novaDm, plain.id as string)).not.toHaveProperty("fileRef");
  });

  it("in a channel: the sandbox's configurer and the memory file's owner read their reference; Ana reads the messages but only { readable: false }", async () => {
    const room = await channel("room", [s.sam, s.alex]);
    await ok(
      s.victor.request("POST", `/api/v1/channels/${room}/members`, {
        kind: "agent",
        id: s.scoutId,
      }) as Promise<Res>,
    );
    await seed(s.scoutId, "out/plan.md", "# Plan\n");
    const sandboxQ = await ok(
      ask(s.victor, room, "@scout is this plan done?", {
        root: "sandbox",
        agentId: s.scoutId,
        path: "out/plan.md",
      }),
    );
    const sandboxView = {
      readable: true,
      root: "sandbox",
      name: "plan.md",
      ref: { root: "sandbox", agentId: s.scoutId, path: "out/plan.md" },
      agentId: s.scoutId,
    };
    expect(sandboxQ.fileRef).toEqual(sandboxView);
    expect((await listed(s.victor, room, sandboxQ.id as string)).fileRef).toEqual(sandboxView);
    expect((await listed(s.alex, room, sandboxQ.id as string)).fileRef).toEqual({ readable: false });
    expect((await listed(s.sam, room, sandboxQ.id as string)).fileRef).toEqual({ readable: false });

    const { fileId } = await memo(s.sam, nova, "notes/room.md", "# For the room\n");
    const memoryQ = await ok(ask(s.sam, room, "@scout can you check my note?", { root: "memory", fileId }));
    expect((await listed(s.sam, room, memoryQ.id as string)).fileRef).toEqual({
      readable: true,
      root: "memory",
      name: "room.md",
      ref: { root: "memory", fileId },
      agentId: null,
    });
    expect((await listed(s.alex, room, memoryQ.id as string)).fileRef).toEqual({ readable: false });

    // The thread read gives each viewer the same view as the list.
    const anaThread = await ok(
      s.alex.request("GET", `/api/v1/messages/${memoryQ.id}/thread`) as Promise<Res>,
    );
    expect(anaThread.root.fileRef).toEqual({ readable: false });
    expect((await createdFrame(room, memoryQ.id as string)).message).not.toHaveProperty("fileRef");
  });

  it("cross-tenant: Eve cannot list the conversation, and messageFileRefsFor in her tenant finds nothing", async () => {
    const { attachmentId: original } = await sendFile(s.sam, novaDm, "acme-brief.pdf");
    const savedFileId = await saveFile(s.sam, original);
    const posted = await ok(ask(s.sam, novaDm, "And this one?", { root: "saved", savedFileId }));

    const res = (await s.eve.request("GET", `/api/v1/conversations/${novaDm}/messages`)) as Res;
    expect(res.status).toBe(404);

    const core = s.stack.built.core;
    for (const viewer of [
      { organizationId: s.orgB, userId: s.eveId },
      { organizationId: s.orgB, userId: s.samId },
    ]) {
      const views = await core.db.withTenant(viewer, (tx) =>
        messageFileRefsFor(tx, core.fileRefs!, viewer, [posted.id as string]),
      );
      expect(views.size).toBe(0);
    }
    // In Sam's own tenant the same call answers his view (the empty map above is the tenant, not the fixture).
    const sam = { organizationId: s.orgA, userId: s.samId };
    const mine = await core.db.withTenant(sam, (tx) =>
      messageFileRefsFor(tx, core.fileRefs!, sam, [posted.id as string]),
    );
    expect(mine.get(posted.id as string)).toMatchObject({ readable: true, root: "saved" });
  });
});
