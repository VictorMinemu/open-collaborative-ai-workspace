import { randomUUID } from "node:crypto";
import { importHeaderSentence, isAgentCardRoute } from "@ocw/contracts";
import { assistantImportFiles, assistantImports } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { storedPreviewHash } from "./service";
import { chatgptConversation, chatgptExportZip } from "./zip-fixtures.test-util";

/**
 * 07.26-11 Task 1 (D-14, D-15, D-17, D-18, D-19, D-20, D-52; AGS4-02, AGS4-07; T-0726-11-T/-E/-I/-I2/-S): the import
 * tracer. Ana uploads her ChatGPT export for her personal agent Nova; the archive is read only by the bounded child;
 * the API replaces a secret, stores the preview with its hash and deletes the raw object; Apply writes the chosen items
 * as flagged files on server-built paths in her private memory with Nova, opens the tainted "Import from ChatGPT" chat
 * with one platform summary card and queues one import turn. Mia (same organization), Sam (its admin) and Leo (another
 * organization) reach nothing. Real PostgreSQL + Redis + Garage and the real bounded child.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};
/** A made-up key in the shape the detector blocks; built at runtime so no scanner flags this file. */
const FAKE_KEY = ["sk", "proj", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5Wy0"].join("-");
/** A sentence only the archive holds: nothing but the memory files may ever carry it. */
const SENTENCE = "Pelican budget review with the northern office";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);

let stack: TestStack;
let storage: TestStorage;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let mia: TestClient;
let leo: TestClient;
let orgId: string;
let orgB: string;
let anaId: string;
let samId: string;
let miaId: string;
let leoId: string;
let novaId: string;
let importId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: { body: Json | null }) => (r.body as { error?: { code?: string } } | null)?.error?.code;

async function joinAs(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(sam.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string];
}

/** Custom instructions, 35 conversations (the 30 newest are kept), one of them holding a fake key and the sentence. */
function exportZip(): Uint8Array {
  const conversations = Array.from({ length: 35 }, (_, i) =>
    chatgptConversation({
      title: i === 0 ? "Budget review" : `Conversation ${i}`,
      updateTime: NOW - i * DAY,
      userTexts: i === 0 ? [`${SENTENCE}. The CRM login is ${FAKE_KEY} for now.`] : [`Question number ${i}`],
      assistantTexts: ["An answer that is never imported."],
      ...(i === 3
        ? {
            instructions: {
              form: "editable" as const,
              userProfile: "I run the sales team at a small company.",
              userInstructions: "Answer briefly, in Spanish.",
            },
          }
        : {}),
    }),
  );
  return chatgptExportZip({ conversations });
}

const row = async (id: string) =>
  (await su.query("select * from app.assistant_imports where id = $1", [id])).rows[0] as Json | undefined;

const jobsOf = async (queue: string, id: string) =>
  (
    await su.query("select data, start_after from pgboss.job where name = $1 and data->>'importId' = $2", [
      queue,
      id,
    ])
  ).rows as Json[];

const auditOf = async (action: string, id: string) =>
  (
    await su.query(
      "select user_id, metadata from app.audit_events where action = $1 and metadata->>'importId' = $2",
      [action, id],
    )
  ).rows as Json[];

/** Every string value in an audit row's metadata is the import's id or its source. */
function expectIdsAndCounts(metadata: Json, source: string) {
  expect(Object.keys(metadata).sort()).toEqual(["bytes", "files", "importId", "items", "source"]);
  for (const [k, v] of Object.entries(metadata)) {
    if (typeof v === "string") expect([importId, source], k).toContain(v);
    else expect(typeof v, k).toBe("number");
  }
}

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock", ...storage.env } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(sam.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...SAM }));
  orgId = setup.organization.id;
  samId = setup.user.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana García");
  [mia, miaId] = await joinAs("mia@example.test", "Mia Torres");
  novaId = (await ok(ana.request("POST", "/api/v1/agents/personal", {}))).agent.id;

  // Leo: an admin of another organization with a real session there (dm-privacy.int.test.ts's move).
  [, leoId] = await joinAs("leo@example.test", "Leo Other");
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("update auth.member set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    leoId,
  ]);
  await su.query("update app.org_members set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    leoId,
  ]);
  await su.query("delete from auth.session where user_id = $1", [leoId]);
  leo = new TestClient(stack.baseUrl);
  await ok(
    leo.request("POST", "/api/auth/sign-in/email", {
      email: "leo@example.test",
      password: "another-long-password",
    }),
  );
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

describe("the import tracer: upload, parse in the child, preview, apply (D-14 … D-20)", () => {
  const zip = exportZip();
  let previewHash: string;
  let items: Json[];
  let date: string;

  it("POST /agents/:id/imports answers a presigned PUT and stores ids only, never the file name", async () => {
    const res = await ok(
      ana.request("POST", `/api/v1/agents/${novaId}/imports`, {
        source: "chatgpt",
        filename: "export-ana-private-name.zip",
        bytes: zip.byteLength,
      }),
    );
    expect(Object.keys(res).sort()).toEqual(["importId", "upload"]);
    expect(Object.keys(res.upload).sort()).toEqual(["expiresAt", "url"]);
    importId = res.importId;
    const r = await row(importId);
    expect(r?.status).toBe("uploading");
    expect(r?.owner_user_id).toBe(anaId);
    expect(r?.agent_id).toBe(novaId);
    expect(r?.raw_object_key).toBe(`org/${orgId}/imports/${anaId}/${importId}/raw`);
    expect(Number(r?.raw_bytes)).toBe(zip.byteLength);
    expect(JSON.stringify(r)).not.toContain("export-ana-private-name");
    const anywhere = await su.query(
      "select count(*)::int as n from app.audit_events where metadata::text like '%export-ana-private-name%'",
    );
    expect(anywhere.rows[0].n).toBe(0);

    const put = await fetch(res.upload.url, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: zip,
    });
    expect(put.ok).toBe(true);
  });

  it("POST /imports/:id/uploaded checks the stored size and queues one ids-only parse job", async () => {
    const view = await ok(ana.request("POST", `/api/v1/imports/${importId}/uploaded`));
    expect(view.status).toBe("parsing");
    expect(view.id).toBe(importId);
    const jobs = await jobsOf("assistant_import.parse", importId);
    expect(jobs).toHaveLength(1);
    expect(Object.keys(jobs[0]?.data ?? {}).sort()).toEqual(["importId", "organizationId", "userId"]);
    expect(jobs[0]?.data).toEqual({ organizationId: orgId, userId: anaId, importId });
    // A second call finds it no longer uploading.
    const again = await ana.request("POST", `/api/v1/imports/${importId}/uploaded`);
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe("preview_stale");
  });

  it("the parse job reads the archive in the child, removes the secret, stores the preview and deletes the raw object", async () => {
    expect(await stack.built.core.jobs.drain("assistant_import.parse")).toBe(1);
    const view = await ok(ana.request("GET", `/api/v1/imports/${importId}`));
    expect(view.status).toBe("ready");
    expect(view.refusalCode).toBeNull();
    expect(view.agentId).toBe(novaId);
    expect(view.source).toBe("chatgpt");
    items = view.preview.items;
    const groups = items.map((i) => i.group);
    expect(groups.filter((g) => g === "instructions")).toHaveLength(1);
    expect(groups.filter((g) => g === "about")).toHaveLength(1);
    expect(groups.filter((g) => g === "conversations")).toHaveLength(30);
    expect(view.itemCount).toBe(items.length);

    const keyed = items.filter((i) => i.text.includes(SENTENCE));
    expect(keyed).toHaveLength(1);
    expect(keyed[0]?.text).toContain("[removed: looked like a secret]");
    expect(keyed[0]?.flag).toBe("secret_removed");
    expect(keyed[0]?.title).toMatch(/^\d{4}-\d{2}-\d{2} · Budget review$/);
    expect(items.filter((i) => i !== keyed[0]).every((i) => i.flag === null)).toBe(true);
    expect(JSON.stringify(view)).not.toContain(FAKE_KEY);
    // The assistant's replies are never imported.
    expect(JSON.stringify(view)).not.toContain("never imported");

    const r = await row(importId);
    previewHash = view.preview.hash;
    expect(previewHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r?.preview_hash).toBe(previewHash);
    expect(storedPreviewHash(r?.preview)).toBe(previewHash);
    expect(JSON.stringify(r?.preview)).not.toContain(FAKE_KEY);
    expect(r?.raw_object_key).toBeNull();
    expect(r?.parsed_at).not.toBeNull();
    date = new Date(r?.parsed_at as string).toISOString().slice(0, 10);
    expect(await stack.built.storage?.head(`org/${orgId}/imports/${anaId}/${importId}/raw`)).toBeNull();
  });

  it("Ana's user: stream hears assistant_import.updated with ids only; parsed is audited with ids and counts", async () => {
    const events = (
      await su.query("select payload from app.stream_events where stream_id = $1 and type = $2", [
        `user:${anaId}`,
        "assistant_import.updated",
      ])
    ).rows as Json[];
    expect(events.length).toBeGreaterThanOrEqual(2);
    for (const e of events) {
      expect(Object.keys(e.payload).sort()).toEqual(["agentId", "importId"]);
      expect(e.payload).toEqual({ importId, agentId: novaId });
    }
    const audits = await auditOf("assistant_import.parsed", importId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(anaId);
    expectIdsAndCounts(audits[0]?.metadata, "chatgpt");
    expect(audits[0]?.metadata.files).toBe(0);
  });

  it("nobody else reaches the import: Mia, Sam (admin) and Leo (another organization) get 404 on every route", async () => {
    const before = await row(importId);
    for (const [who, c] of [
      ["Mia", mia],
      ["Sam", sam],
      ["Leo", leo],
    ] as const) {
      for (const [method, path, body] of [
        ["GET", `/api/v1/imports/${importId}`, undefined],
        ["POST", `/api/v1/imports/${importId}/uploaded`, undefined],
        ["POST", `/api/v1/imports/${importId}/apply`, { itemIds: [items[0]?.id], previewHash }],
      ] as const) {
        const res = await c.request(method, path, body);
        expect(res.status, `${who} ${method} ${path}`).toBe(404);
        expect(codeOf(res), `${who} ${method} ${path}`).toBe("import_not_found");
        expect(JSON.stringify(res.body)).not.toContain(SENTENCE);
      }
    }
    const mine = await mia.request("POST", `/api/v1/agents/${novaId}/imports`, {
      source: "chatgpt",
      filename: "x.zip",
      bytes: 10,
    });
    expect(mine.status).toBe(404);
    expect(codeOf(mine)).toBe("agent_not_found");
    const theirs = await leo.request("POST", `/api/v1/agents/${novaId}/imports`, {
      source: "chatgpt",
      filename: "x.zip",
      bytes: 10,
    });
    expect(theirs.status).toBe(404);
    expect(codeOf(theirs)).toBe("agent_not_found");
    expect(await row(importId)).toEqual(before);
    // Through the app role (RLS, no owner filter in the query), every other person sees 0 rows; Ana sees hers.
    const visible = (organizationId: string, userId: string | null) =>
      stack.built.core.db.withTenant({ organizationId, userId }, async (tx) => ({
        imports: (await tx.select({ id: assistantImports.id }).from(assistantImports)).length,
        files: (await tx.select({ id: assistantImportFiles.id }).from(assistantImportFiles)).length,
      }));
    expect(await visible(orgId, miaId)).toEqual({ imports: 0, files: 0 });
    expect(await visible(orgId, samId)).toEqual({ imports: 0, files: 0 });
    expect(await visible(orgId, null)).toEqual({ imports: 0, files: 0 });
    expect(await visible(orgB, leoId)).toEqual({ imports: 0, files: 0 });
    expect((await visible(orgId, anaId)).imports).toBe(1);
  });

  it("a declared size above the limit is 413 too_large; a paste is not this route's", async () => {
    const big = await ana.request("POST", `/api/v1/agents/${novaId}/imports`, {
      source: "chatgpt",
      filename: "huge.zip",
      bytes: stack.env.importMaxBytes + 1,
    });
    expect(big.status).toBe(413);
    expect(codeOf(big)).toBe("too_large");
    expect(JSON.stringify(big.body)).not.toContain("huge.zip");
    const paste = await ana.request("POST", `/api/v1/agents/${novaId}/imports`, {
      source: "paste",
      text: "## Stored memories\nNone",
    });
    expect(paste.status).toBe(400);
  });

  it("a ready import applied with another preview hash is 409 preview_stale and writes nothing", async () => {
    const files = await su.query("select count(*)::int as n from app.memory_files");
    const stale = await ana.request("POST", `/api/v1/imports/${importId}/apply`, {
      itemIds: items.map((i) => i.id),
      previewHash: "0".repeat(64),
    });
    expect(stale.status).toBe(409);
    expect(codeOf(stale)).toBe("preview_stale");
    expect((await su.query("select count(*)::int as n from app.memory_files")).rows[0].n).toBe(
      files.rows[0].n,
    );
    expect((await su.query("select count(*)::int as n from app.assistant_import_files")).rows[0].n).toBe(0);
    expect(
      (await su.query("select count(*)::int as n from app.agent_chats where origin_kind = 'import'")).rows[0]
        .n,
    ).toBe(0);
    expect((await row(importId))?.status).toBe("ready");
  });

  it("Apply writes flagged files on server-built paths, opens the tainted import chat with one summary card and queues one turn", async () => {
    const res = await ok(
      ana.request("POST", `/api/v1/imports/${importId}/apply`, {
        itemIds: items.map((i) => i.id),
        previewHash,
      }),
    );
    expect(res.routines).toEqual([]);
    expect(res.services).toEqual([]);
    expect(res.counts).toEqual({ instructions: 1, about: 1, conversations: 30 });
    const chatId = res.chatId as string;

    const scope = (
      await su.query(
        "select id from app.memory_scopes where kind = 'personal' and agent_id = $1 and personal_owner_user_id = $2",
        [novaId, anaId],
      )
    ).rows[0] as Json;
    const files = (
      await su.query(
        "select id, path, content, version, outside_content from app.memory_files where scope_id = $1 and path like 'imported/%' order by path",
        [scope.id],
      )
    ).rows as Json[];
    expect(files).toHaveLength(32);
    const folder = `imported/chatgpt/${date}/`;
    expect(files.map((f) => f.path)).toContain(`${folder}instructions.md`);
    expect(files.map((f) => f.path)).toContain(`${folder}about-me.md`);
    expect(
      files.filter((f) =>
        /^imported\/chatgpt\/[0-9-]+\/conversations\/\d{4}-\d{2}-\d{2}-01\.md$/.test(f.path),
      ),
    ).not.toHaveLength(0);
    for (const f of files) {
      expect(f.path.startsWith(folder), f.path).toBe(true);
      expect(f.content.startsWith(`${importHeaderSentence("ChatGPT", date)}\n\n# `), f.path).toBe(true);
      expect(f.outside_content, f.path).toBe(true);
      expect(f.version).toBe(1);
      expect(f.content).not.toContain(FAKE_KEY);
    }
    const revisions = (
      await su.query(
        "select version, outside_content from app.memory_file_revisions where file_id = any($1::uuid[])",
        [files.map((f) => f.id)],
      )
    ).rows as Json[];
    expect(revisions).toHaveLength(32);
    expect(revisions.every((r) => r.version === 1 && r.outside_content === true)).toBe(true);

    const recorded = (
      await su.query(
        "select memory_file_id, scope_id, path, version_written, owner_user_id from app.assistant_import_files where import_id = $1",
        [importId],
      )
    ).rows as Json[];
    expect(recorded).toHaveLength(32);
    expect(new Set(recorded.map((r) => r.memory_file_id))).toEqual(new Set(files.map((f) => f.id)));
    expect(
      recorded.every((r) => r.version_written === 1 && r.owner_user_id === anaId && r.scope_id === scope.id),
    ).toBe(true);

    const r = await row(importId);
    expect(r?.status).toBe("applied");
    expect(r?.applied_at).not.toBeNull();
    expect(r?.conversation_id).toBe(chatId);
    expect(r?.summary_message_id).not.toBeNull();
    expect(r?.file_count).toBe(32);

    const chat = (await su.query("select * from app.agent_chats where conversation_id = $1", [chatId]))
      .rows[0];
    expect(chat).toMatchObject({
      agent_id: novaId,
      owner_user_id: anaId,
      title: "Import from ChatGPT",
      emoji: "inbox",
      origin_kind: "import",
      origin_ref: importId,
      tainted: true,
    });
    const page = await ok(ana.request("GET", `/api/v1/conversations/${chatId}/messages`));
    expect(page.messages).toHaveLength(1);
    const card = page.messages[0].card as Json;
    expect(page.messages[0].id).toBe(r?.summary_message_id);
    expect(card.kind).toBe("generic");
    expect(card.title).toBe("Imported from ChatGPT");
    expect(card.platformOwned ?? true).toBe(true);
    expect(card.fields.map((f: Json) => f.label)).toEqual(["Saved", "Where"]);
    expect(card.fields[0].value).toBe("1 instructions file, 1 about-me file, 30 conversations");
    expect(card.fields[1].value).toBe(`Your private memory › imported/chatgpt/${date}`);
    expect(card.actions).toHaveLength(1);
    expect(card.actions[0].kind).toBe("open");
    expect(card.actions[0].target).toBe(
      `/agent/${novaId}/files/memory/${scope.id}/imported/chatgpt/${date}/`,
    );
    expect(isAgentCardRoute(card.actions[0].target)).toBe(true);
    expect(JSON.stringify(page)).not.toContain(SENTENCE);

    const turns = await jobsOf("assistant_import.turn", importId);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.data).toEqual({ organizationId: orgId, userId: anaId, importId });

    const audits = await auditOf("assistant_import.applied", importId);
    expect(audits).toHaveLength(1);
    expectIdsAndCounts(audits[0]?.metadata, "chatgpt");
    expect(audits[0]?.metadata.items).toBe(32);
    expect(audits[0]?.metadata.files).toBe(32);

    const view = await ok(ana.request("GET", `/api/v1/imports/${importId}`));
    expect(view.status).toBe("applied");
    expect(view.chatId).toBe(chatId);
    expect(view.fileCount).toBe(32);
  });

  it("a second apply of an applied import is 409 preview_stale", async () => {
    const again = await ana.request("POST", `/api/v1/imports/${importId}/apply`, {
      itemIds: items.map((i) => i.id),
      previewHash,
    });
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe("preview_stale");
    expect((await su.query("select count(*)::int as n from app.assistant_import_files")).rows[0].n).toBe(32);
  });
});
