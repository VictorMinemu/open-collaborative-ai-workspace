import { randomUUID } from "node:crypto";
import { CreateImportResponse, ImportListResponse, ImportView } from "@ocw/contracts";
import { assistantImportFiles, assistantImports } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * 07.26-26 Task 4 (D-20; AGS4-02; T-0726-26-I): an import and its file list are their owner's alone. Through the app
 * role (RLS, `withTenant`), Mia (another member), Sam (the organization's admin), a user-less transaction and Leo
 * (another organization) read 0 rows of Ana's `assistant_imports` and `assistant_import_files`, by id and unfiltered,
 * and none of them can write a row naming Ana as its owner; over REST every import route answers them 404. No policy
 * is changed by this suite. Real PostgreSQL + Redis.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

const PASTED = [
  "## Stored memories",
  "- Ana keeps a pelican mug on her desk",
  "## About me",
  "Ana García, head of sales.",
  "## Tools and services",
  "- Holded",
  "END OF EXPORT",
].join("\n");

let stack: TestStack;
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
let applied: string;
let ready: string;
let hash: string;
let itemIds: string[];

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

async function paste(): Promise<{ id: string; view: ImportView }> {
  const id = CreateImportResponse.parse(
    await ok(ana.request("POST", `/api/v1/agents/${novaId}/imports`, { source: "paste", text: PASTED })),
  ).importId;
  return { id, view: ImportView.parse(await ok(ana.request("GET", `/api/v1/imports/${id}`))) };
}

/** What a transaction as `userId` (null: user-less) in `organizationId` reads of the two tables. */
const visible = (organizationId: string, userId: string | null) =>
  stack.built.core.db.withTenant({ organizationId, userId }, async (tx) => ({
    imports: (await tx.select({ id: assistantImports.id }).from(assistantImports)).length,
    files: (await tx.select({ id: assistantImportFiles.id }).from(assistantImportFiles)).length,
    byId: (
      await tx
        .select({ id: assistantImports.id })
        .from(assistantImports)
        .where(eq(assistantImports.id, applied))
    ).length,
    filesById: (
      await tx
        .select({ id: assistantImportFiles.id })
        .from(assistantImportFiles)
        .where(eq(assistantImportFiles.importId, applied))
    ).length,
  }));

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(sam.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...SAM }));
  orgId = setup.organization.id;
  samId = setup.user.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana García");
  [mia, miaId] = await joinAs("mia@example.test", "Mia Torres");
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

  // Ana's applied import (with its file list) and a ready one.
  const first = await paste();
  applied = first.id;
  await ok(
    ana.request("POST", `/api/v1/imports/${applied}/apply`, {
      itemIds: first.view.preview?.items.map((i) => i.id),
      previewHash: first.view.preview?.hash,
    }),
  );
  const second = await paste();
  ready = second.id;
  hash = second.view.preview?.hash as string;
  itemIds = second.view.preview?.items.map((i) => i.id) ?? [];
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("owner-only import rows (D-20; T-0726-26-I)", () => {
  it("Ana reads her imports and file list; Mia, Sam, a user-less session and Leo read 0 rows, by id and unfiltered", async () => {
    const mine = await visible(orgId, anaId);
    expect(mine).toEqual({ imports: 2, files: 2, byId: 1, filesById: 2 });
    const none = { imports: 0, files: 0, byId: 0, filesById: 0 };
    expect(await visible(orgId, miaId)).toEqual(none);
    expect(await visible(orgId, samId)).toEqual(none);
    expect(await visible(orgId, null)).toEqual(none);
    expect(await visible(orgB, leoId)).toEqual(none);
    // Leo's session in Ana's organization id reads nothing either (he is not its member; the owner rule alone).
    expect(await visible(orgId, leoId)).toEqual(none);
  });

  it("Mia cannot write a row naming Ana as the owner (WITH CHECK), nor change or delete Ana's", async () => {
    const insertImport = stack.built.core.db.withTenant({ organizationId: orgId, userId: miaId }, (tx) =>
      tx.insert(assistantImports).values({
        organizationId: orgId,
        agentId: novaId,
        ownerUserId: anaId,
        source: "paste",
        status: "failed",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    );
    await expect(insertImport).rejects.toThrow();
    const fileId = (
      (
        await su.query("select memory_file_id from app.assistant_import_files where import_id = $1 limit 1", [
          applied,
        ])
      ).rows[0] as Json
    ).memory_file_id as string;
    const insertFile = stack.built.core.db.withTenant({ organizationId: orgId, userId: miaId }, (tx) =>
      tx.insert(assistantImportFiles).values({
        organizationId: orgId,
        importId: applied,
        ownerUserId: anaId,
        memoryFileId: fileId,
        scopeId: randomUUID(),
        path: "imported/paste/x.md",
        versionWritten: 1,
      }),
    );
    await expect(insertFile).rejects.toThrow();
    // Updates and deletes through Mia's and Sam's sessions match no row.
    for (const userId of [miaId, samId]) {
      const changed = await stack.built.core.db.withTenant({ organizationId: orgId, userId }, async (tx) => ({
        updated: (
          await tx
            .update(assistantImports)
            .set({ status: "undone" })
            .where(eq(assistantImports.id, applied))
            .returning({ id: assistantImports.id })
        ).length,
        deleted: (
          await tx
            .delete(assistantImportFiles)
            .where(eq(assistantImportFiles.importId, applied))
            .returning({ id: assistantImportFiles.id })
        ).length,
      }));
      expect(changed).toEqual({ updated: 0, deleted: 0 });
    }
    const after = (await su.query("select status from app.assistant_imports where id = $1", [applied]))
      .rows[0];
    expect(after?.status).toBe("applied");
    expect(
      (
        await su.query("select count(*)::int as n from app.assistant_import_files where import_id = $1", [
          applied,
        ])
      ).rows[0].n,
    ).toBe(2);
  });

  it("over REST Mia, Sam and Leo get 404 on every import route; Leo's list for Nova is 404", async () => {
    const before = (
      await su.query("select * from app.assistant_imports where owner_user_id = $1 order by id", [anaId])
    ).rows;
    for (const [who, c] of [
      ["Mia", mia],
      ["Sam", sam],
      ["Leo", leo],
    ] as const) {
      for (const id of [applied, ready]) {
        for (const [method, path, body] of [
          ["GET", `/api/v1/imports/${id}`, undefined],
          ["GET", `/api/v1/imports/${id}/undo-preview`, undefined],
          ["POST", `/api/v1/imports/${id}/undo`, undefined],
          ["POST", `/api/v1/imports/${id}/discard`, undefined],
          ["POST", `/api/v1/imports/${id}/paste`, { text: PASTED }],
          ["POST", `/api/v1/imports/${id}/apply`, { itemIds, previewHash: hash }],
        ] as const) {
          const res = await c.request(method, path, body);
          expect(res.status, `${who} ${method} ${path}`).toBe(404);
          expect(codeOf(res), `${who} ${method} ${path}`).toBe("import_not_found");
          expect(JSON.stringify(res.body)).not.toContain("pelican");
        }
      }
      const list = await c.request("GET", `/api/v1/agents/${novaId}/imports`);
      expect(list.status, `${who} list`).toBe(404);
      expect(codeOf(list), `${who} list`).toBe("agent_not_found");
    }
    expect(
      (await su.query("select * from app.assistant_imports where owner_user_id = $1 order by id", [anaId]))
        .rows,
    ).toEqual(before);
    // Ana's own list holds both.
    const mine = ImportListResponse.parse(await ok(ana.request("GET", `/api/v1/agents/${novaId}/imports`)));
    expect(mine.imports.map((i) => i.id).sort()).toEqual([applied, ready].sort());
    // No object storage on this server: only a paste works, so there is no upload limit to show.
    expect(mine.maxUploadBytes).toBeNull();
  });
});
