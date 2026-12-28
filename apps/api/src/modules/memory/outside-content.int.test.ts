import { randomUUID } from "node:crypto";
import { MEMORY_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import type { MemoryActor } from "./access";

/**
 * 07.26-24 (AGS4-01, AGS4-02; D-07, D-17, D-49, D-54, D-56, D-57): the memory-file rules behind the profile and the
 * import, on a real PostgreSQL + Redis. Imported text keeps its outside-content flag through every change by every
 * actor until the person alone marks it reviewed; it never becomes a root file the turn loader injects; the root
 * PROFILE.md of a personal scope is at most 6 KiB with no secret whoever writes it, and only the person writes it.
 *
 * Cast: Sam (the setup admin); Ana (standard) with her personal agent Nova; Mia (standard); Leo, organization B's
 * admin. Fixture: Ana's file under `imported/chatgpt/2026-12-01/`, flagged by the superuser on the file and its
 * version-1 revision (the state 07.26-11's import leaves).
 */

let stack: TestStack;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let mia: TestClient;
let leo: TestClient;
let orgId: string;
let orgB: string;
let anaId: string;
let leoId: string;
let novaId: string;
let scopeId: string;
let rootId: string;

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Record<string, unknown> | null };

async function ok(res: Promise<Res>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function fails(
  res: Promise<Res>,
  status: number,
): Promise<{ code: string; message?: string; details?: Json }> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return (r.body as Json).error as { code: string; message?: string; details?: Json };
}

/** Phase 33 (D-03): the personal-root PROFILE.md bound, one byte over it, and the refusal both carry. */
const PROFILE_LIMIT = MEMORY_LIMITS.profileBytes;
const PROFILE_OVER = PROFILE_LIMIT + 1;
const PROFILE_TOO_LARGE = {
  code: "profile_too_large",
  details: { bytes: PROFILE_OVER, limit: PROFILE_LIMIT },
};

async function joinAs(email: string, name: string, role: "standard" | "admin") {
  const inv = await ok(sam.request("POST", "/api/v1/invitations", { email, role }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

/** A credential-shaped canary built from parts (no whole key literal in the repository). */
const ANTHROPIC_KEY = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");

const fileRow = async (fileId: string) =>
  (
    await su.query(
      "select path, version, content, outside_content, deleted_at from app.memory_files where id = $1",
      [fileId],
    )
  ).rows[0] as Json;

const revisionFlags = async (fileId: string) =>
  (
    await su.query(
      "select version, outside_content from app.memory_file_revisions where file_id = $1 order by version",
      [fileId],
    )
  ).rows.map((r) => [r.version as number, r.outside_content as boolean]);

const revisionCount = async (fileId: string) =>
  Number(
    (await su.query("select count(*) from app.memory_file_revisions where file_id = $1", [fileId])).rows[0]
      .count,
  );

const auditRows = async (action: string, resourceId: string) =>
  (
    await su.query(
      "select actor_kind, actor_id, user_id, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at",
      [action, resourceId],
    )
  ).rows as Json[];

const changedEvents = async (fileId: string) =>
  (
    await su.query(
      "select stream_id, payload from app.stream_events where type = 'memory.changed' and payload->>'fileId' = $1 order by seq",
      [fileId],
    )
  ).rows as Array<{ stream_id: string; payload: Json }>;

/** Ana writes `path` in her private scope with Nova, then the superuser flags it and its version-1 revision. */
async function flaggedFile(path: string, content = "Imported from ChatGPT on 2026-12-01.\n- likes tea\n") {
  const file = await ok(ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, { path, content }));
  await su.query("update app.memory_files set outside_content = true where id = $1", [file.id]);
  await su.query("update app.memory_file_revisions set outside_content = true where file_id = $1", [file.id]);
  return file.id as string;
}

const asAna: MemoryActor = { kind: "user", userId: "" };
const novaActor = (): MemoryActor => ({ kind: "agent", agentId: novaId, onBehalfOfUserId: anaId });

/** One approval request Nova asked of Ana (what an approved proposal's apply carries). */
async function approvedActor(): Promise<MemoryActor> {
  const approvalId = (
    await su.query(
      `insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash,
         requested_by_agent_id, requested_for_user_id, expires_at)
       values ($1, 'memory.write', 'server_apply', 'memory_proposal', gen_random_uuid(), repeat('a', 64), $2, $3,
         now() + interval '1 day') returning id`,
      [orgId, novaId, anaId],
    )
  ).rows[0].id as string;
  return { kind: "approved", agentId: novaId, onBehalfOfUserId: anaId, approvalRequestId: approvalId };
}

/** The memory service as `actor`, in Ana's organization (the user lens is Ana's for her own and approved writes). */
const service = <T>(actor: MemoryActor, fn: (tx: Tx) => Promise<T>) =>
  stack.built.core.db.withTenant(
    { organizationId: orgId, userId: actor.kind === "agent" ? null : anaId },
    (tx) => fn(tx),
  );

const update = (actor: MemoryActor, fileId: string, content: string, expectedVersion: number) =>
  service(actor, (tx) =>
    stack.built.memory.writeFile(tx, actor, { op: "update", fileId, content, expectedVersion }),
  );

async function thrownCode(
  p: Promise<unknown>,
): Promise<{ statusCode: number; code: string; details?: Json }> {
  try {
    await p;
  } catch (err) {
    return err as { statusCode: number; code: string; details?: Json };
  }
  throw new Error("expected the call to be refused");
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(
    sam.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Sam Ortiz",
      email: "sam@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana Pérez", "standard");
  [mia] = await joinAs("mia@example.test", "Mia Costa", "standard");
  [leo, leoId] = await joinAs("leo@example.test", "Leo Brandt", "standard");
  asAna.userId = anaId;
  novaId = (await ok(ana.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  const scope = await ok(ana.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: novaId }));
  scopeId = scope.id;
  rootId = (await ok(ana.request("GET", `/api/v1/memory/scopes/${scopeId}/file?path=MEMORY.md`))).id;

  // Leo moves into organization B as its admin (cross-tenant.int.test.ts).
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
    orgB,
    `evil-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [leoId]);
  await su.query("delete from app.org_members where user_id = $1", [leoId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    leoId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Leo', 'admin')",
    [orgB, leoId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, leoId]);
  expect((await ok(leo.request("GET", "/api/v1/me/permissions"))).role).toBe("admin");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

// ---------------------------------------------------------------- the sticky flag (D-17, D-57)

describe("the Imported flag is sticky (D-17, D-57)", () => {
  let fileId: string;

  it("a flagged file keeps the flag across update, rename and restore by Ana", async () => {
    fileId = await flaggedFile("imported/chatgpt/2026-12-01/memory.md");
    const v2 = await ok(
      ana.request("PUT", `/api/v1/memory/files/${fileId}`, {
        content: "Imported from ChatGPT on 2026-12-01.\n- likes tea\n- edited by Ana\n",
        expectedVersion: 1,
      }),
    );
    expect(v2).toMatchObject({ version: 2, outsideContent: true });
    const v3 = await ok(
      ana.request("POST", `/api/v1/memory/files/${fileId}/rename`, {
        path: "imported/chatgpt/2026-12-01/notes.md",
        expectedVersion: 2,
      }),
    );
    expect(v3).toMatchObject({
      version: 3,
      path: "imported/chatgpt/2026-12-01/notes.md",
      outsideContent: true,
    });
    const v4 = await service(asAna, (tx) =>
      stack.built.memory.appendToFile(tx, asAna, {
        scopeId,
        path: "imported/chatgpt/2026-12-01/notes.md",
        text: "- appended by Ana",
      }),
    );
    expect(v4).toEqual({ fileId, version: 4 });
    expect((await fileRow(fileId)).outside_content).toBe(true);
    expect(await revisionFlags(fileId)).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
    ]);
  });

  it("by an approved agent write and by Nova's own write", async () => {
    const approved = await update(await approvedActor(), fileId, "- approved by Ana\n", 4);
    expect(approved).toMatchObject({ version: 5, outsideContent: true });
    const own = await update(novaActor(), fileId, "- Nova's own write\n", 5);
    expect(own).toMatchObject({ version: 6, outsideContent: true });
    expect((await fileRow(fileId)).outside_content).toBe(true);
    expect((await revisionFlags(fileId)).slice(4)).toEqual([
      [5, true],
      [6, true],
    ]);
  });

  it("and by restore of an old revision: a flagged revision brings it back; an unflagged one keeps it", async () => {
    const reviewed = await ok(ana.request("POST", `/api/v1/memory/files/${fileId}/reviewed`));
    expect(reviewed).toMatchObject({ version: 6, outsideContent: false });
    const v7 = await ok(
      ana.request("PUT", `/api/v1/memory/files/${fileId}`, {
        content: "- reviewed text\n",
        expectedVersion: 6,
      }),
    );
    expect(v7).toMatchObject({ version: 7, outsideContent: false });
    expect((await revisionFlags(fileId)).at(-1)).toEqual([7, false]);

    const v8 = await ok(
      ana.request("POST", `/api/v1/memory/files/${fileId}/restore`, { version: 1, expectedVersion: 7 }),
    );
    expect(v8).toMatchObject({ version: 8, outsideContent: true });
    expect((await revisionFlags(fileId)).at(-1)).toEqual([8, true]);

    const v9 = await ok(
      ana.request("POST", `/api/v1/memory/files/${fileId}/restore`, { version: 7, expectedVersion: 8 }),
    );
    expect(v9).toMatchObject({ version: 9, content: "- reviewed text\n", outsideContent: true });
    expect((await fileRow(fileId)).outside_content).toBe(true);
    expect((await revisionFlags(fileId)).at(-1)).toEqual([9, true]);
  });
});

// ---------------------------------------------------------------- flagged roots (D-49)

describe("a flagged file never becomes a root file (D-49)", () => {
  it("renaming a flagged file onto MEMORY.md or PROFILE.md (any casing) → 422 outside_content_root, unchanged", async () => {
    const fileId = await flaggedFile("imported/chatgpt/2026-12-01/about-me.md");
    const before = await fileRow(fileId);
    for (const path of ["MEMORY.md", "memory.md", "PROFILE.md", "Profile.md"]) {
      const err = await fails(
        ana.request("POST", `/api/v1/memory/files/${fileId}/rename`, { path, expectedVersion: 1 }),
        422,
      );
      expect(err.code, path).toBe("outside_content_root");
    }
    expect(await fileRow(fileId)).toEqual(before);
    expect(await revisionCount(fileId)).toBe(1);
  });

  it("the reviewed (unflagged) copy may become PROFILE.md, and the profile rule then applies to it", async () => {
    const fileId = await flaggedFile("imported/chatgpt/2026-12-01/instructions.md", "## Who you are\nAna.\n");
    await ok(ana.request("POST", `/api/v1/memory/files/${fileId}/reviewed`));
    const renamed = await ok(
      ana.request("POST", `/api/v1/memory/files/${fileId}/rename`, {
        path: "PROFILE.md",
        expectedVersion: 1,
      }),
    );
    expect(renamed).toMatchObject({ path: "PROFILE.md", version: 2, outsideContent: false });
    const err = await fails(
      ana.request("PUT", `/api/v1/memory/files/${fileId}`, {
        content: "a".repeat(PROFILE_OVER),
        expectedVersion: 2,
      }),
      422,
    );
    expect(err).toMatchObject(PROFILE_TOO_LARGE);
    expect((await fileRow(fileId)).version).toBe(2);
  });

  it("an oversized file renamed onto PROFILE.md is refused like a write of it", async () => {
    const fileId = (
      await ok(
        ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, {
          path: "drafts/long.md",
          content: "b".repeat(PROFILE_OVER),
        }),
      )
    ).id as string;
    // PROFILE.md exists now: delete it first so only the profile rule can refuse the rename.
    const profile = await ok(ana.request("GET", `/api/v1/memory/scopes/${scopeId}/file?path=PROFILE.md`));
    await ok(ana.request("DELETE", `/api/v1/memory/files/${profile.id}?expectedVersion=${profile.version}`));
    const err = await fails(
      ana.request("POST", `/api/v1/memory/files/${fileId}/rename`, {
        path: "PROFILE.md",
        expectedVersion: 1,
      }),
      422,
    );
    expect(err.code).toBe("profile_too_large");
    expect((await fileRow(fileId)).path).toBe("drafts/long.md");
  });
});

// ---------------------------------------------------------------- the profile rule for every actor (D-07, D-54, D-56)

describe("the profile rule holds for every actor (D-54)", () => {
  let profileId: string;
  const clean = "## Who you are\nAna, in sales.\n\n## Goals\nClose Q1.\n";

  it("Ana's PROFILE.md over 6 KiB → 422 profile_too_large; a secret anywhere in the text → secret_detected", async () => {
    const big = await fails(
      ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, {
        path: "PROFILE.md",
        content: "c".repeat(PROFILE_OVER),
      }),
      422,
    );
    expect(PROFILE_TOO_LARGE.details).toEqual({ bytes: 6_145, limit: 6_144 });
    expect(big).toMatchObject(PROFILE_TOO_LARGE);
    expect(big.message).toBe(`The profile is over ${PROFILE_LIMIT / 1024} KB`);
    expect(big.message).toBe("The profile is over 6 KB");
    const created = await ok(
      ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, { path: "PROFILE.md", content: clean }),
    );
    profileId = created.id;
    expect(created).toMatchObject({ version: 1, outsideContent: false });

    const tooLarge = await fails(
      ana.request("PUT", `/api/v1/memory/files/${profileId}`, {
        content: "c".repeat(PROFILE_OVER),
        expectedVersion: 1,
      }),
      422,
    );
    expect(tooLarge).toMatchObject(PROFILE_TOO_LARGE);

    // A secret on a line already there (planted below the API) still refuses Ana's edit of another line: the whole
    // text is checked, not the added lines only.
    await su.query("update app.memory_files set content = $2 where id = $1", [
      profileId,
      `## Who you are\nkey ${ANTHROPIC_KEY}\n\n## Goals\nClose Q1.\n`,
    ]);
    const secret = await fails(
      ana.request("PUT", `/api/v1/memory/files/${profileId}`, {
        content: `## Who you are\nkey ${ANTHROPIC_KEY}\n\n## Goals\nClose Q2.\n`,
        expectedVersion: 1,
      }),
      422,
    );
    expect(secret.code).toBe("secret_detected");
    expect(JSON.stringify(secret)).not.toContain(ANTHROPIC_KEY);
    await su.query("update app.memory_files set content = $2 where id = $1", [profileId, clean]);
    expect(await fileRow(profileId)).toMatchObject({ version: 1, content: clean });
    expect(await revisionCount(profileId)).toBe(1);
  });

  it("the approved and agent actors through the service: profile_too_large for the large text, profile_card_only for a clean one; nothing written", async () => {
    for (const actor of [await approvedActor(), novaActor()]) {
      expect(
        await thrownCode(update(actor, profileId, "d".repeat(PROFILE_OVER), 1)),
        actor.kind,
      ).toMatchObject({
        statusCode: 422,
        ...PROFILE_TOO_LARGE,
      });
      expect(await thrownCode(update(actor, profileId, `${clean}- more\n`, 1)), actor.kind).toMatchObject({
        statusCode: 409,
        code: "profile_card_only",
      });
      expect(
        await thrownCode(
          service(actor, (tx) =>
            stack.built.memory.appendToFile(tx, actor, { scopeId, path: "PROFILE.md", text: "- more" }),
          ),
        ),
        actor.kind,
      ).toMatchObject({ statusCode: 409, code: "profile_card_only" });
    }
    // Nova renaming one of her own notes onto PROFILE.md is refused the same way (no PROFILE.md clash first).
    const noteId = (
      await ok(
        ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, {
          path: "notes/nova.md",
          content: "- hi\n",
        }),
      )
    ).id as string;
    await ok(ana.request("DELETE", `/api/v1/memory/files/${profileId}?expectedVersion=1`));
    const actor = novaActor();
    expect(
      await thrownCode(
        service(actor, (tx) =>
          stack.built.memory.writeFile(tx, actor, {
            op: "rename",
            fileId: noteId,
            path: "PROFILE.md",
            expectedVersion: 1,
          }),
        ),
      ),
    ).toMatchObject({ statusCode: 409, code: "profile_card_only" });
    expect(
      await thrownCode(
        service(actor, (tx) =>
          stack.built.memory.writeFile(tx, actor, {
            op: "create",
            scopeId,
            path: "profile.md",
            content: clean,
          }),
        ),
      ),
    ).toMatchObject({ statusCode: 409, code: "profile_card_only" });
    expect(await fileRow(noteId)).toMatchObject({ path: "notes/nova.md", version: 1 });
    expect(
      (
        await su.query(
          "select count(*)::int as n from app.memory_files where scope_id = $1 and lower(path) = 'profile.md' and deleted_at is null",
          [scopeId],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

// ---------------------------------------------------------------- Mark as reviewed (D-17, D-57; UI-SPEC R11)

describe("only Ana clears the flag: POST /memory/files/:id/reviewed", () => {
  let fileId: string;

  it("as Ana clears it and audits memory.file_reviewed {scopeId, fileId}, once per real change", async () => {
    fileId = await flaggedFile("imported/chatgpt/2026-12-01/projects/q1.md");
    const eventsBefore = (await changedEvents(fileId)).length;
    const reviewed = await ok(ana.request("POST", `/api/v1/memory/files/${fileId}/reviewed`));
    expect(reviewed).toMatchObject({ id: fileId, version: 1, outsideContent: false });
    expect(await fileRow(fileId)).toMatchObject({ version: 1, outside_content: false });
    // Revisions keep their history.
    expect(await revisionFlags(fileId)).toEqual([[1, true]]);

    const audits = await auditRows("memory.file_reviewed", fileId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_kind: "user", actor_id: anaId, user_id: anaId });
    expect(audits[0]?.metadata).toEqual({ scopeId, fileId });
    const events = (await changedEvents(fileId)).slice(eventsBefore);
    expect(events).toEqual([{ stream_id: `user:${anaId}`, payload: { scopeId, fileId, version: 1 } }]);

    // A second call: the same answer, no second audit row, no event.
    expect(await ok(ana.request("POST", `/api/v1/memory/files/${fileId}/reviewed`))).toMatchObject({
      outsideContent: false,
    });
    expect(await auditRows("memory.file_reviewed", fileId)).toHaveLength(1);
    expect((await changedEvents(fileId)).slice(eventsBefore)).toHaveLength(1);
  });

  it("as Mia or Sam → 404 and the flag stays; Leo's organization sees nothing", async () => {
    const flagged = await flaggedFile("imported/chatgpt/2026-12-01/projects/q2.md");
    for (const [who, c] of [
      ["Mia", mia],
      ["Sam", sam],
      ["Leo", leo],
    ] as const) {
      expect((await c.request("POST", `/api/v1/memory/files/${flagged}/reviewed`)).status, who).toBe(404);
    }
    expect((await leo.request("GET", `/api/v1/memory/files/${flagged}`)).status).toBe(404);
    expect(await fileRow(flagged)).toMatchObject({ outside_content: true, version: 1 });
    expect(await auditRows("memory.file_reviewed", flagged)).toEqual([]);
    const leoRows = await stack.built.core.db.withTenant({ organizationId: orgB, userId: leoId }, (tx) =>
      tx.execute(sql`select id from app.memory_files where scope_id = ${scopeId}`),
    );
    expect(leoRows.rows).toHaveLength(0);
  });

  it("an agent actor through the service cannot clear it (only the person)", async () => {
    const flagged = await flaggedFile("imported/chatgpt/2026-12-01/projects/q3.md");
    const actor = novaActor();
    expect(
      await thrownCode(
        service(actor, (tx) => stack.built.memory.writeFile(tx, actor, { op: "review", fileId: flagged })),
      ),
    ).toMatchObject({ statusCode: 403 });
    expect((await fileRow(flagged)).outside_content).toBe(true);
  });
});

// ---------------------------------------------------------------- the DTOs (D-17)

describe("the file DTOs carry outsideContent", () => {
  it("the scope list, GET by id and the PUT answer: true for the flagged file, false for MEMORY.md", async () => {
    const fileId = await flaggedFile("imported/chatgpt/2026-12-01/topics/tea.md");
    const list = await ok(ana.request("GET", `/api/v1/memory/scopes/${scopeId}/files`));
    const byId = new Map((list.files as Json[]).map((f) => [f.id, f]));
    expect(byId.get(fileId)?.outsideContent).toBe(true);
    expect(byId.get(rootId)?.outsideContent).toBe(false);
    for (const f of list.files as Json[]) expect(typeof f.outsideContent, f.path).toBe("boolean");

    expect((await ok(ana.request("GET", `/api/v1/memory/files/${fileId}`))).outsideContent).toBe(true);
    expect((await ok(ana.request("GET", `/api/v1/memory/files/${rootId}`))).outsideContent).toBe(false);
    const put = await ok(
      ana.request("PUT", `/api/v1/memory/files/${fileId}`, { content: "- green tea\n", expectedVersion: 1 }),
    );
    expect(put.outsideContent).toBe(true);
  });
});
