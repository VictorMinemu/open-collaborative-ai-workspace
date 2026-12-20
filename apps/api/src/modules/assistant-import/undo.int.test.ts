import { randomUUID } from "node:crypto";
import { CreateImportResponse, ImportView, UndoPreview } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { type ImportCtx, rawKey, runImportSweep } from "./service";

/**
 * 07.26-26 Task 3 (D-19, D-20; AGS4-02; T-0726-26-T/-R): Undo removes only what an import wrote and Ana did not change,
 * for 30 days, and the hourly sweep keeps nothing longer than D-19 says (raw uploads 24 h, previews 7 days, applied
 * file lists 30 days), in every organization, each row in its owner's own tenant. Real PostgreSQL + Redis + Garage.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

/** An answer to the export prompt that writes five files: memory, instructions, about-me and two projects. */
const PASTED = [
  "## Stored memories",
  "- Ana keeps a pelican mug on her desk",
  "## How I want you to answer",
  "Answer briefly.",
  "## About me",
  "Ana García, head of sales.",
  "## Projects",
  "- Pelican CRM - the new CRM rollout",
  "- Spring fair: the stand for April",
  "END OF EXPORT",
].join("\n");

let stack: TestStack;
let storage: TestStorage;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let mia: TestClient;
let leo: TestClient;
let kim: TestClient;
let orgId: string;
let orgB: string;
let anaId: string;
let samId: string;
let miaId: string;
let leoId: string;
let kimId: string;
let novaId: string;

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

const row = async (id: string) =>
  (await su.query("select * from app.assistant_imports where id = $1", [id])).rows[0] as Json | undefined;

const fileRows = async (id: string) =>
  (
    await su.query(
      "select memory_file_id, path, version_written from app.assistant_import_files where import_id = $1 order by path",
      [id],
    )
  ).rows as Json[];

const memoryFile = async (id: string) =>
  (await su.query("select id, path, content, version, deleted_at from app.memory_files where id = $1", [id]))
    .rows[0] as Json;

const ctx = (): ImportCtx => ({
  core: stack.built.core,
  memory: stack.built.memory,
  storage: stack.built.storage,
});

async function resetImportLimits() {
  const redis = stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*import:*");
  if (keys.length > 0) await redis.del(keys);
}

/** Ana pastes the answer and applies every item; answers the import id. */
async function pasteAndApply(): Promise<string> {
  const id = CreateImportResponse.parse(
    await ok(ana.request("POST", `/api/v1/agents/${novaId}/imports`, { source: "paste", text: PASTED })),
  ).importId;
  const view = ImportView.parse(await ok(ana.request("GET", `/api/v1/imports/${id}`)));
  await ok(
    ana.request("POST", `/api/v1/imports/${id}/apply`, {
      itemIds: view.preview?.items.map((i) => i.id),
      previewHash: view.preview?.hash,
    }),
  );
  return id;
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
  [kim, kimId] = await joinAs("kim@example.test", "Kim Lee");
  novaId = (await ok(ana.request("POST", "/api/v1/agents/personal", {}))).agent.id;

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
  vi.restoreAllMocks();
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

describe("undo an applied import (D-19)", () => {
  let importId: string;
  let files: Json[];
  let edited: Json;
  let removed: Json;

  it("undo-preview lists the deletable files and only the edited one as kept", async () => {
    await resetImportLimits();
    importId = await pasteAndApply();
    files = await fileRows(importId);
    expect(files).toHaveLength(5);
    [edited, removed] = [files[0] as Json, files[1] as Json];

    // Ana edits one file (a normal memory update) and deletes another.
    await ok(
      ana.request("PUT", `/api/v1/memory/files/${edited.memory_file_id}`, {
        content: "My own notes now.",
        expectedVersion: 1,
      }),
    );
    await ok(ana.request("DELETE", `/api/v1/memory/files/${removed.memory_file_id}?expectedVersion=1`));

    const preview = UndoPreview.parse(
      await ok(ana.request("GET", `/api/v1/imports/${importId}/undo-preview`)),
    );
    expect(preview).toEqual({ deletable: 3, kept: [{ path: edited.path }] });
  });

  it("undo deletes only unchanged versions, keeps the edited one and audits assistant_import.undone", async () => {
    const bytes = (
      await su.query(
        "select coalesce(sum(bytes), 0)::int as n from app.memory_files where id = any($1::uuid[])",
        [files.slice(2).map((f) => f.memory_file_id)],
      )
    ).rows[0].n as number;
    const res = UndoPreview.parse(await ok(ana.request("POST", `/api/v1/imports/${importId}/undo`)));
    expect(res).toEqual({ deletable: 3, kept: [{ path: edited.path }] });

    for (const f of files.slice(2)) expect((await memoryFile(f.memory_file_id)).deleted_at).not.toBeNull();
    const mine = await memoryFile(edited.memory_file_id);
    expect(mine.deleted_at).toBeNull();
    expect(mine.content).toBe("My own notes now.");
    expect(mine.version).toBe(2);
    // The deletes are Ana's own, through the memory module (revisions and audit like any delete).
    const deletes = (
      await su.query(
        "select count(*)::int as n from app.audit_events where action = 'memory.file_deleted' and user_id = $1",
        [anaId],
      )
    ).rows[0].n as number;
    expect(deletes).toBe(4);

    const r = await row(importId);
    expect(r?.status).toBe("undone");
    expect(r?.undone_at).not.toBeNull();
    expect(await fileRows(importId)).toEqual([]);
    const audits = (
      await su.query(
        "select user_id, metadata from app.audit_events where action = 'assistant_import.undone' and resource_id = $1",
        [importId],
      )
    ).rows as Json[];
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(anaId);
    expect(Object.keys(audits[0]?.metadata).sort()).toEqual([
      "bytes",
      "files",
      "importId",
      "items",
      "source",
    ]);
    expect(audits[0]?.metadata).toEqual({ importId, source: "paste", items: 5, files: 3, bytes });

    // The import chat and its summary card stay.
    const chatId = r?.conversation_id as string;
    expect(chatId).toBeTruthy();
    expect(
      (await su.query("select 1 from app.agent_chats where conversation_id = $1", [chatId])).rowCount,
    ).toBe(1);
    const page = await ok(ana.request("GET", `/api/v1/conversations/${chatId}/messages`));
    expect(page.messages.length).toBeGreaterThanOrEqual(1);
    expect(ImportView.parse(await ok(ana.request("GET", `/api/v1/imports/${importId}`))).status).toBe(
      "undone",
    );

    for (const [method, path] of [
      ["POST", `/api/v1/imports/${importId}/undo`],
      ["GET", `/api/v1/imports/${importId}/undo-preview`],
    ] as const) {
      const again = await ana.request(method, path);
      expect(again.status, path).toBe(409);
      expect(codeOf(again), path).toBe("import_expired");
    }
  });

  it("a change that races in between the check and the delete keeps that file (memory_version_conflict)", async () => {
    await resetImportLimits();
    const id = await pasteAndApply();
    const raced = (await fileRows(id))[0] as Json;
    const memory = stack.built.memory;
    const original = memory.writeFile.bind(memory);
    const spy = vi.spyOn(memory, "writeFile").mockImplementationOnce(async (tx, actor, op) => {
      // Another tab saves the file after the undo read its version.
      await su.query("update app.memory_files set version = version + 1, content = 'raced' where id = $1", [
        raced.memory_file_id,
      ]);
      return original(tx, actor, op);
    });
    try {
      const res = UndoPreview.parse(await ok(ana.request("POST", `/api/v1/imports/${id}/undo`)));
      expect(res).toEqual({ deletable: 4, kept: [{ path: raced.path }] });
    } finally {
      spy.mockRestore();
    }
    const file = await memoryFile(raced.memory_file_id);
    expect(file.deleted_at).toBeNull();
    expect(file.content).toBe("raced");
    expect((await row(id))?.status).toBe("undone");
  });

  it("after 30 days undo-preview and undo answer import_expired; Mia, Sam and Leo get 404", async () => {
    await resetImportLimits();
    const old = await pasteAndApply();
    await su.query("update app.assistant_imports set applied_at = now() - interval '31 days' where id = $1", [
      old,
    ]);
    for (const [method, path] of [
      ["GET", `/api/v1/imports/${old}/undo-preview`],
      ["POST", `/api/v1/imports/${old}/undo`],
    ] as const) {
      const res = await ana.request(method, path);
      expect(res.status, path).toBe(409);
      expect(codeOf(res), path).toBe("import_expired");
      for (const [who, c] of [
        ["Mia", mia],
        ["Sam", sam],
        ["Leo", leo],
      ] as const) {
        const theirs = await c.request(method, path);
        expect(theirs.status, `${who} ${path}`).toBe(404);
        expect(codeOf(theirs), `${who} ${path}`).toBe("import_not_found");
      }
    }
    expect((await row(old))?.status).toBe("applied");
    expect(await fileRows(old)).toHaveLength(5);
  });
});

describe("the retention sweep (D-19)", () => {
  const ids: Record<string, string> = {};

  async function agentOf(c: TestClient): Promise<string> {
    return (await ok(c.request("POST", "/api/v1/agents/personal", {}))).agent.id as string;
  }

  /** A row aged through the superuser client; `raw` puts an object at its key first. */
  async function insert(p: {
    org: string;
    owner: string;
    agent: string;
    status: string;
    raw?: boolean;
    created?: string;
    extra?: Record<string, unknown>;
  }): Promise<string> {
    const id = randomUUID();
    const key = p.raw ? rawKey(p.org, p.owner, id) : null;
    if (key) await stack.built.storage?.put(key, new Uint8Array([1, 2, 3]), "application/octet-stream");
    const extra = p.extra ?? {};
    const cols = Object.keys(extra);
    await su.query(
      `insert into app.assistant_imports
         (id, organization_id, agent_id, owner_user_id, source, status, raw_object_key, raw_bytes, created_at,
          expires_at${cols.map((c) => `, ${c}`).join("")})
       values ($1, $2, $3, $4, 'chatgpt', $5, $6, 3, now() - $7::interval, now() + interval '1 day'
               ${cols.map((_, i) => `, $${i + 8}`).join("")})`,
      [id, p.org, p.agent, p.owner, p.status, key, p.created ?? "0 minutes", ...Object.values(extra)],
    );
    return id;
  }

  beforeAll(async () => {
    await resetImportLimits();
    const miaBot = await agentOf(mia);
    const samBot = await agentOf(sam);
    const kimBot = await agentOf(kim);
    const leoBot = await agentOf(leo);
    // Ana's fresh ones first: her next import would expire her own stale upload (the caps), not the sweep.
    ids.freshReady = CreateImportResponse.parse(
      await ok(ana.request("POST", `/api/v1/agents/${novaId}/imports`, { source: "paste", text: PASTED })),
    ).importId;
    ids.freshApplied = await pasteAndApply();
    // Due: a raw upload and a raw read 25 h old, a preview 8 days old, an applied file list 31 days old, and a raw
    // upload in the second organization.
    ids.uploading = await insert({
      org: orgId,
      owner: anaId,
      agent: novaId,
      status: "uploading",
      raw: true,
      created: "25 hours",
    });
    ids.parsing = await insert({
      org: orgId,
      owner: miaId,
      agent: miaBot,
      status: "parsing",
      raw: true,
      created: "25 hours",
    });
    ids.ready = await insert({
      org: orgId,
      owner: samId,
      agent: samBot,
      status: "ready",
      created: "8 days",
      extra: {
        preview: JSON.stringify({ view: { source: "chatgpt", items: [] }, meta: {}, services: [] }),
        preview_hash: "a".repeat(64),
        parsed_at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
      },
    });
    ids.applied = (
      (
        await su.query(
          "select id from app.assistant_imports where owner_user_id = $1 and status = 'applied' and applied_at < now() - interval '30 days'",
          [anaId],
        )
      ).rows[0] as Json
    ).id;
    ids.otherOrg = await insert({
      org: orgB,
      owner: leoId,
      agent: leoBot,
      status: "uploading",
      raw: true,
      created: "25 hours",
    });
    // Fresh, never touched: an upload, a read, a preview and an applied import with its file list.
    ids.freshUploading = await insert({
      org: orgId,
      owner: samId,
      agent: samBot,
      status: "uploading",
      raw: true,
    });
    ids.freshParsing = await insert({
      org: orgId,
      owner: kimId,
      agent: kimBot,
      status: "parsing",
      raw: true,
    });
  });

  it("removes raw objects older than 24 h, previews older than 7 days and file lists older than 30 days", async () => {
    const retained = ["freshUploading", "freshParsing", "freshReady", "freshApplied"];
    const before: Record<string, Json> = {};
    for (const key of retained) {
      const original = await row(ids[key] as string);
      if (!original) throw new Error(`Missing fresh import fixture for ${key}`);
      before[key] = original;
    }
    const freshFiles = await fileRows(ids.freshApplied as string);
    expect(freshFiles).toHaveLength(5);
    const info = vi.spyOn(stack.built.core.log, "info");

    const out = await runImportSweep(ctx(), new Date());
    expect(out).toEqual({ due: 5, raw: 3, previews: 1, fileLists: 1, failed: 0 });

    const uploading = await row(ids.uploading as string);
    expect(uploading?.status).toBe("expired");
    expect(uploading?.raw_object_key).toBeNull();
    expect(await stack.built.storage?.head(rawKey(orgId, anaId, ids.uploading as string))).toBeNull();

    const parsing = await row(ids.parsing as string);
    expect(parsing?.status).toBe("failed");
    expect(parsing?.refusal_code).toBe("timeout");
    expect(parsing?.raw_object_key).toBeNull();
    expect(await stack.built.storage?.head(rawKey(orgId, miaId, ids.parsing as string))).toBeNull();

    const ready = await row(ids.ready as string);
    expect(ready?.status).toBe("expired");
    expect(ready?.preview).toBeNull();
    expect(ready?.preview_hash).toBeNull();

    const applied = await row(ids.applied as string);
    expect(applied?.status).toBe("applied");
    expect(await fileRows(ids.applied as string)).toEqual([]);

    // The second organization's row, swept in its own tenant.
    const other = await row(ids.otherOrg as string);
    expect(other?.status).toBe("expired");
    expect(other?.raw_object_key).toBeNull();
    expect(await stack.built.storage?.head(rawKey(orgB, leoId, ids.otherOrg as string))).toBeNull();

    // Owners hear their changed imports (ids only); a dropped file list changes no status.
    for (const [id, owner] of [
      [ids.uploading, anaId],
      [ids.parsing, miaId],
      [ids.ready, samId],
      [ids.otherOrg, leoId],
    ] as const) {
      const ev = (
        await su.query(
          "select payload from app.stream_events where stream_id = $1 and type = 'assistant_import.updated' and payload->>'importId' = $2",
          [`user:${owner}`, id],
        )
      ).rows as Json[];
      expect(ev, id).toHaveLength(1);
      expect(Object.keys(ev[0]?.payload).sort()).toEqual(["agentId", "importId"]);
    }

    // Fresh rows of every status are untouched.
    for (const k of retained) {
      expect(await row(ids[k] as string), k).toEqual(before[k]);
    }
    expect(await fileRows(ids.freshApplied as string)).toEqual(freshFiles);
    expect(
      await stack.built.storage?.head(rawKey(orgId, samId, ids.freshUploading as string)),
    ).not.toBeNull();

    // Counts only in the log.
    const logged = info.mock.calls.filter((c) => c[1] === "assistant import sweep");
    expect(logged).toHaveLength(1);
    expect(Object.keys(logged[0]?.[0] as object).sort()).toEqual([
      "due",
      "failed",
      "fileLists",
      "previews",
      "raw",
    ]);
    info.mockRestore();

    // Undo of the swept import answers import_expired; a second run finds nothing.
    const undo = await ana.request("POST", `/api/v1/imports/${ids.applied}/undo`);
    expect(undo.status).toBe(409);
    expect(codeOf(undo)).toBe("import_expired");
    expect(await runImportSweep(ctx(), new Date())).toEqual({
      due: 0,
      raw: 0,
      previews: 0,
      fileLists: 0,
      failed: 0,
    });
  });

  it("draining assistant_import.sweep once runs the same sweep", async () => {
    await su.query(
      "update app.assistant_imports set created_at = now() - interval '25 hours' where id = $1",
      [ids.freshUploading],
    );
    await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "assistant_import.sweep", {}),
    );
    expect(await stack.built.core.jobs.drain("assistant_import.sweep")).toBe(1);
    const swept = await row(ids.freshUploading as string);
    expect(swept?.status).toBe("expired");
    expect(swept?.raw_object_key).toBeNull();
    expect(await stack.built.storage?.head(rawKey(orgId, samId, ids.freshUploading as string))).toBeNull();
    // The other fresh rows are still untouched.
    expect((await row(ids.freshParsing as string))?.status).toBe("parsing");
    expect((await row(ids.freshReady as string))?.status).toBe("ready");
  });
});
