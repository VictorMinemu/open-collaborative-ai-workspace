import { randomUUID } from "node:crypto";
import { FILE_LIMITS, UploadsList } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient, WEB_ORIGIN } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";

/**
 * 07.25-28 Task 1 (AGS3-01, AGS3-08; D-02, D-22; UI-SPEC R12, § 3.4): Files › Uploads › In chats. `GET
 * /agents/:id/files/uploads?cursor=&q=` lists the files of the viewer's DM and of every agent chat with one of their own
 * personal agents they can read (archived chats included), newest first, 50 per page with an opaque keyset cursor. Only
 * the files sent with a live message: unsent, pending, deleted and channel files never; nobody else's chats ever; a
 * foreign agent, a team bot and an unknown id answer the same 404. Real PostgreSQL + Redis + Garage.
 *
 * Cast: Sam (the stack's `sam`) owns the personal agents Nova and Pager; Ana (the stack's `alex` client) owns her own
 * personal agent; Scout is organization A's team bot; Eve (the stack's `eve`, organization B) stands in for "Mia
 * (Globex)", the other tenant.
 */

let storage: TestStorage;
let s: SandboxStack;
let novaId: string;
let novaDm: string;
let anaAgentId: string;
let anaDm: string;

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "latin1");

/** `who` uploads `name` into `conversationId` and sends it with a message; the attachment and the message ids. */
async function sendFile(who: TestClient, conversationId: string, name: string) {
  const attachmentId = await uploadAttachment(who, conversationId, {
    name,
    type: "application/pdf",
    bytes: PDF,
  });
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `here is ${name}`,
      attachmentIds: [attachmentId],
    }) as Promise<Res>,
  );
  // This suite reuses the same DM. End the simulated reply before a later file can enter its queue.
  await finishFixtureTurns(s.stack, s.su, conversationId);
  return { attachmentId, messageId: msg.id as string };
}

const uploadsRes = (who: TestClient, agentId: string, query: Record<string, string> = {}) => {
  const qs = new URLSearchParams(query).toString();
  return who.request("GET", `/api/v1/agents/${agentId}/files/uploads${qs ? `?${qs}` : ""}`) as Promise<Res>;
};
const uploads = async (who: TestClient, agentId: string, query: Record<string, string> = {}) =>
  UploadsList.parse(await ok(uploadsRes(who, agentId, query)));

/** Every page of `who`'s uploads with `agentId`, following the cursor. */
async function allUploads(who: TestClient, agentId: string, query: Record<string, string> = {}) {
  const items: UploadsList["items"] = [];
  let cursor: string | null = null;
  do {
    const page: UploadsList = await uploads(who, agentId, cursor ? { ...query, cursor } : query);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** `who` starts a chat with `agentId` by a first message and names it `title`; the conversation id. */
async function newChat(who: TestClient, agentId: string, title: string) {
  const created = await ok(
    who.request("POST", `/api/v1/agents/${agentId}/chats`, { body: title }) as Promise<Res>,
  );
  const id = created.chat.id as string;
  await ok(who.request("PATCH", `/api/v1/agent-chats/${id}`, { title }) as Promise<Res>);
  return id;
}

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  const ana = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  anaAgentId = ana.agent.id as string;
  anaDm = ana.dmId as string;
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("Files › Uploads › In chats (07.25-28 Task 1)", () => {
  it("only the viewer's DM and readable agent chats with that agent, newest first, archived included", async () => {
    const dm = await sendFile(s.sam, novaDm, "dm-brief.pdf");
    const tripChat = await newChat(s.sam, novaId, "Trip plan");
    const trip = await sendFile(s.sam, tripChat, "trip.pdf");
    const oldChat = await newChat(s.sam, novaId, "Old stuff");
    const old = await sendFile(s.sam, oldChat, "old-notes.pdf");
    await ok(s.sam.request("PATCH", `/api/v1/agent-chats/${oldChat}`, { archived: true }) as Promise<Res>);
    // A file Sam sends in a channel is never one of his files with Nova.
    const deals = await ok(
      s.sam.request("POST", "/api/v1/channels", {
        name: `deals-${randomUUID().slice(0, 6)}`,
      }) as Promise<Res>,
    );
    const channelFile = await sendFile(s.sam, deals.id as string, "channel-offer.pdf");

    const titleOf = async (conversationId: string) =>
      (await s.su.query("select title from app.agent_chats where conversation_id = $1", [conversationId]))
        .rows[0]?.title as string;

    const res = await fetch(`${s.stack.baseUrl}/api/v1/agents/${novaId}/files/uploads`, {
      headers: { origin: WEB_ORIGIN, cookie: s.sam.cookieHeader },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const list = UploadsList.parse(await res.json());
    expect(list.nextCursor).toBeNull();
    expect(list.items).toEqual([
      {
        attachmentId: old.attachmentId,
        filename: "old-notes.pdf",
        contentType: "application/pdf",
        size: PDF.length,
        createdAt: expect.any(String),
        conversationId: oldChat,
        conversationTitle: "Old stuff",
        messageId: old.messageId,
      },
      {
        attachmentId: trip.attachmentId,
        filename: "trip.pdf",
        contentType: "application/pdf",
        size: PDF.length,
        createdAt: expect.any(String),
        conversationId: tripChat,
        conversationTitle: "Trip plan",
        messageId: trip.messageId,
      },
      {
        attachmentId: dm.attachmentId,
        filename: "dm-brief.pdf",
        contentType: "application/pdf",
        size: PDF.length,
        createdAt: expect.any(String),
        conversationId: novaDm,
        // The DM is the agent's first chat: its row's title, as the chat list shows it.
        conversationTitle: await titleOf(novaDm),
        messageId: dm.messageId,
      },
    ]);
    expect(list.items.map((i) => i.attachmentId)).not.toContain(channelFile.attachmentId);
  });

  it("another member's agent chats never", async () => {
    const anaFile = await sendFile(s.alex, anaDm, "ana-salary.pdf");
    const anaChat = await newChat(s.alex, anaAgentId, "Ana's plans");
    const anaChatFile = await sendFile(s.alex, anaChat, "ana-plan.pdf");
    const samFile = await sendFile(s.sam, novaDm, "sam-only.pdf");

    const samIds = (await allUploads(s.sam, novaId)).map((i) => i.attachmentId);
    expect(samIds).toContain(samFile.attachmentId);
    expect(samIds).not.toContain(anaFile.attachmentId);
    expect(samIds).not.toContain(anaChatFile.attachmentId);

    const anaItems = await allUploads(s.alex, anaAgentId);
    expect(anaItems.map((i) => i.attachmentId).sort()).toEqual(
      [anaFile.attachmentId, anaChatFile.attachmentId].sort(),
    );
  });

  it("a deleted message's attachment never; an upload never completed or never sent never", async () => {
    const gone = await sendFile(s.sam, novaDm, "deleted-later.pdf");
    expect((await allUploads(s.sam, novaId)).map((i) => i.attachmentId)).toContain(gone.attachmentId);
    await ok(s.sam.request("DELETE", `/api/v1/messages/${gone.messageId}`) as Promise<Res>);
    const pending = await uploadAttachment(
      s.sam,
      novaDm,
      { name: "half-done.pdf", type: "application/pdf", bytes: PDF },
      { complete: false },
    );
    const unsent = await uploadAttachment(s.sam, novaDm, {
      name: "never-sent.pdf",
      type: "application/pdf",
      bytes: PDF,
    });

    const ids = (await allUploads(s.sam, novaId)).map((i) => i.attachmentId);
    expect(ids).not.toContain(gone.attachmentId);
    expect(ids).not.toContain(pending);
    expect(ids).not.toContain(unsent);
  });

  it("q filters by name case-insensitively and literally", async () => {
    await sendFile(s.sam, novaDm, "trip-budget.pdf");
    const percent = await sendFile(s.sam, novaDm, "100%-done.pdf");
    const underscore = await sendFile(s.sam, novaDm, "a_b.pdf");

    const upper = (await allUploads(s.sam, novaId, { q: "TRIP" })).map((i) => i.filename);
    expect(upper).toContain("trip-budget.pdf");
    expect(upper).toContain("trip.pdf");
    expect(upper.every((n) => n.toLowerCase().includes("trip"))).toBe(true);

    const pct = await allUploads(s.sam, novaId, { q: "%" });
    expect(pct.map((i) => i.attachmentId)).toEqual([percent.attachmentId]);
    const und = await allUploads(s.sam, novaId, { q: "_" });
    expect(und.map((i) => i.attachmentId)).toEqual([underscore.attachmentId]);
    expect((await allUploads(s.sam, novaId, { q: "no-such-name" })).length).toBe(0);
  });

  it("pages of 50 with a stable cursor: no duplicates or gaps when a new file arrives between pages", async () => {
    const pager = await ok(
      s.sam.request("POST", "/api/v1/agents/personal", { name: "Pager" }) as Promise<Res>,
    );
    const pagerId = pager.agent.id as string;
    const pagerDm = pager.dmId as string;
    const carrier = await ok(
      s.sam.request("POST", `/api/v1/conversations/${pagerDm}/messages`, {
        body: "many files",
      }) as Promise<Res>,
    );
    // 53 sent files, ten to a second (ties on the creation time are broken by id).
    await s.su.query(
      `insert into app.attachments (organization_id, conversation_id, message_id, uploader_id, filename, declared_type,
         content_type, size_bytes, sha256, status, created_at, completed_at)
       select $1, $2, $3, $4, 'bulk-' || g || '.pdf', 'application/pdf', 'application/pdf', 10, repeat('a', 64), 'ready',
         now() - interval '1 hour' - (g / 10) * interval '1 second', now()
       from generate_series(1, 53) g`,
      [s.orgA, pagerDm, carrier.id, s.samId],
    );
    expect(FILE_LIMITS.uploadsPageSize).toBe(50);

    const first = await uploads(s.sam, pagerId);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    // A new file arrives between the two calls: it is newer than everything, so it is not on the next page.
    const late = await sendFile(s.sam, pagerDm, "late.pdf");
    const second = await uploads(s.sam, pagerId, { cursor: first.nextCursor! });
    expect(second.items).toHaveLength(3);
    expect(second.nextCursor).toBeNull();

    const seen = [...first.items, ...second.items].map((i) => i.attachmentId);
    expect(new Set(seen).size).toBe(53);
    expect(seen).not.toContain(late.attachmentId);
    const all = [...first.items, ...second.items];
    for (let i = 1; i < all.length; i++) {
      const [a, b] = [all[i - 1]!, all[i]!];
      const newerOrTie =
        a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.attachmentId > b.attachmentId);
      expect(newerOrTie).toBe(true);
    }
    // The fresh first page now starts with the new file.
    expect((await uploads(s.sam, pagerId)).items[0]?.attachmentId).toBe(late.attachmentId);
  });

  it("a tampered cursor → 400 invalid_cursor", async () => {
    for (const cursor of [
      "not-a-cursor",
      Buffer.from(JSON.stringify({ t: "yesterday", i: randomUUID() })).toString("base64url"),
      Buffer.from(JSON.stringify({ t: new Date().toISOString(), i: "x" })).toString("base64url"),
      Buffer.from(JSON.stringify({ t: new Date().toISOString(), i: randomUUID(), extra: 1 })).toString(
        "base64url",
      ),
    ]) {
      const r = await uploadsRes(s.sam, novaId, { cursor });
      expect(r.status).toBe(400);
      expect(codeOf(r)).toBe("invalid_cursor");
    }
  });

  it("a foreign or team agent id → the same 404 agent_not_found", async () => {
    for (const id of [anaAgentId, s.scoutId, randomUUID()]) {
      const r = await uploadsRes(s.sam, id);
      expect(r.status).toBe(404);
      expect(codeOf(r)).toBe("agent_not_found");
      expect(r.body?.error?.message).toBe("Agent not found");
    }
  });

  it("cross-tenant: another organization's member gets 404 for Nova and an empty list for her own agent", async () => {
    const r = await uploadsRes(s.eve, novaId);
    expect(r.status).toBe(404);
    expect(codeOf(r)).toBe("agent_not_found");

    const mia = await ok(s.eve.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    expect(await uploads(s.eve, mia.agent.id as string)).toEqual({ items: [], nextCursor: null });
    // And Sam's files never show through her agent.
    const r2 = await uploadsRes(s.sam, mia.agent.id as string);
    expect(r2.status).toBe(404);
    expect((r2.body as Json | null)?.items).toBeUndefined();
  });
});
