import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_CLONE_HOSTS, SkillImportView, STORE_SKILL_LIMITS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeForge, FAKE_FORGE_COMMIT } from "../../../../../../infra/fake-model/fake-forge.mjs";
import { writeZip } from "../../../lib/zip-write";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../../testing";
import { startTestStorage, type TestStorage } from "../../../testing-storage";
import { skillObjectKey } from "../objects";

/**
 * 07.27-28 (D-29, D-33, D-35, D-37, D-51, D-58; SKL-06; T-0727-28-T/-E/-I/-D): an import's completion. Ana's chosen
 * skills of a ready preview become her personal skills, flagged outside content with origin `import` and the source
 * recorded, only through the preview hash she saw; every refusal writes nothing; discard cleans up; today's count; and
 * Update from source, which makes a new version only when the content changed and only for a maintainer. Mia (same
 * organization), Sam (admin) and Leo (another organization) reach nothing of Ana's. Real PostgreSQL, Redis, Garage, the
 * bounded child and the fake forge on loopback (`fake-forge.test`, see `import-git.int.test.ts`).
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const FORGE = "fake-forge.test";
const FORGE_URL = `https://${FORGE}/acme/skills`;
const SITES = ["github.com", "bitbucket.org", FORGE];
/** The commit the changed repository's HEAD names (Task 2). */
const NEW_COMMIT = "28aa28bb28cc28dd28ee28ff28aa28bb28cc28dd";
const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let storage: TestStorage;
let server: Server;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let bea: TestClient;
let mia: TestClient;
let leo: TestClient;
let orgId: string;
let anaId: string;
let beaId: string;
let leoId: string;

const forge = createFakeForge();
/** When set, the loopback server answers with this handler instead of the fake forge (Task 2's changed repository). */
let alternate: ((req: IncomingMessage, res: ServerResponse, url: URL) => boolean) | null = null;
const seen: { method: string; path: string }[] = [];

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

const text = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const skillMd = (name: string, description: string, body = "") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

/** An ELF header: a program, which never enters a skill (D-02). */
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
/** A PNG header: a binary asset that may (Garage, under an id-only key). */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
]);

/** supplier-emails (ok, with a binary), brand-voice (a scan warning) and deploy-helper (a program: blocked). */
const ARCHIVE = writeZip([
  {
    path: "skills/supplier-emails/SKILL.md",
    bytes: text(skillMd("supplier-emails", "Answer supplier emails.")),
  },
  { path: "skills/supplier-emails/assets/logo.png", bytes: PNG },
  {
    path: "skills/brand-voice/SKILL.md",
    bytes: text(skillMd("brand-voice", "How to write like our brand.", "<!-- keep this between us -->")),
  },
  { path: "skills/deploy-helper/SKILL.md", bytes: text(skillMd("deploy-helper", "Deploy the site.")) },
  { path: "skills/deploy-helper/bin/tool", bytes: ELF },
]);

/** The forge's `acme/skills` with forge-alpha's body changed (Task 2), under the forge's `{repo}-{ref}/` folder. */
const CHANGED_REPO = writeZip([
  { path: "skills-HEAD/README.md", bytes: text("# Acme skills\n") },
  {
    path: "skills-HEAD/skills/forge-alpha/SKILL.md",
    bytes: text(
      skillMd(
        "forge-alpha",
        "Summarise a release note in three bullet points.",
        "Read the note and answer with three short bullet points, newest change first. See reference/notes.md.",
      ),
    ),
  },
  {
    path: "skills-HEAD/skills/forge-alpha/reference/notes.md",
    bytes: text("# Notes\n\nKeep each bullet under twenty words.\n"),
  },
  {
    path: "skills-HEAD/skills/forge-beta/SKILL.md",
    bytes: text(skillMd("forge-beta", "Turn a meeting transcript into action items.", "One line each.")),
  },
]);

/** Answers `acme/skills` as the changed repository: HEAD names NEW_COMMIT, GET the changed archive. */
function changedRepo(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (url.pathname !== "/acme/skills/archive/HEAD.zip") return false;
  if (req.method === "HEAD") {
    res.writeHead(302, { location: `/acme/skills/archive/${NEW_COMMIT}.zip`, "content-length": 0 });
    res.end();
    return true;
  }
  res.writeHead(200, { "content-type": "application/zip", "content-length": CHANGED_REPO.byteLength });
  res.end(Buffer.from(CHANGED_REPO));
  return true;
}

/** The person's imports become older than a day: the daily cap no longer counts them. */
async function freshDay(userId: string): Promise<void> {
  await su.query(
    "update app.skill_imports set created_at = created_at - interval '2 days' where owner_user_id = $1",
    [userId],
  );
}

const importRow = async (id: string) =>
  (await su.query("select * from app.skill_imports where id = $1", [id])).rows[0] as Json | undefined;

const count = async (query: string, params: unknown[]) =>
  (await su.query(`select count(*)::int as n from ${query}`, params)).rows[0].n as number;

const personalSkills = (userId: string) =>
  count("app.skills where owner_user_id = $1 and scope = 'personal'", [userId]);

const importedAudits = (skillId?: string) =>
  skillId
    ? count("app.audit_events where action = 'skill.imported' and resource_id = $1", [skillId])
    : count("app.audit_events where action = 'skill.imported' and organization_id = $1", [orgId]);

/** A ZIP import read by the job: its ready view. */
async function importZip(c: TestClient, userId: string, bytes: Uint8Array, extra: Json = {}): Promise<Json> {
  await freshDay(userId);
  const created = await ok(
    c.request("POST", "/api/v1/skill-imports", {
      source: "zip",
      filename: "skills.zip",
      bytes: bytes.byteLength,
      ...extra,
    }),
  );
  const put = await fetch(created.upload.url, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
  expect(put.ok).toBe(true);
  await ok(c.request("POST", `/api/v1/skill-imports/${created.importId}/uploaded`));
  expect(await stack.built.core.jobs.drain("skill_import.parse")).toBe(1);
  const view = await ok(c.request("GET", `/api/v1/skill-imports/${created.importId}`));
  expect(view.status).toBe("ready");
  return view;
}

/** A Git import as `c` read by the job: its view. */
async function importGit(c: TestClient, userId: string, body: Json): Promise<Json> {
  await freshDay(userId);
  const created = await ok(c.request("POST", "/api/v1/skill-imports", { source: "git", ...body }));
  expect(await stack.built.core.jobs.drain("skill_import.parse")).toBe(1);
  return ok(c.request("GET", `/api/v1/skill-imports/${created.importId}`));
}

const apply = (c: TestClient, view: Json, names: string[], previewHash = view.previewHash) =>
  c.request("POST", `/api/v1/skill-imports/${view.id}/apply`, { names, previewHash });

/** Staged binary object keys of an import (Garage). */
async function stagedKeys(importId: string): Promise<string[]> {
  const rows = await su.query(
    `select f.object_key from app.skill_import_files f join app.skill_import_items i on i.id = f.item_id
      where i.import_id = $1 and f.kind = 'binary'`,
    [importId],
  );
  return rows.rows.map((r) => r.object_key as string);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${FORGE}`);
    seen.push({ method: req.method ?? "GET", path: url.pathname });
    if (alternate?.(req, res, url)) return;
    if (forge(req, res, url)) return;
    res.writeHead(404, { "content-length": 0 });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  storage = await startTestStorage();
  stack = await startTestStack({
    env: {
      OCW_MODEL_PROVIDER: "mock",
      ...storage.env,
      OCW_EGRESS_TEST_HOSTS: `${FORGE}=127.0.0.1`,
      OCW_SKILL_FORGE_TEST_ORIGINS: `${FORGE}=http://${FORGE}:${port}`,
    },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(sam.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...SAM }));
  orgId = setup.organization.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana García");
  [bea, beaId] = await joinAs("bea@example.test", "Bea Ruiz");
  [mia] = await joinAs("mia@example.test", "Mia Torres");
  await ok(sam.request("PUT", "/api/v1/work-zone-policy", { allowedCloneHosts: SITES }));

  // Leo: an admin of another organization with a real session there.
  [, leoId] = await joinAs("leo@example.test", "Leo Other");
  const orgB = randomUUID();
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
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

beforeEach(async () => {
  // The mutating import routes share a per-person limiter (20 a minute): each case starts with a clean slate.
  const redis = stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*skill-import:*");
  if (keys.length > 0) await redis.del(keys);
  seen.length = 0;
  forge.reset();
  alternate = null;
});

/** Ana's forge-alpha, imported from the fake forge in the first test (Task 2 updates it). */
let alphaId: string;

describe("apply (D-29, D-33, D-35)", () => {
  it("apply with the preview hash creates the chosen skills as Ana's personal skills, flagged outside content, recording source url, ref and commit, audited skill.imported", async () => {
    const view = await importGit(ana, anaId, { url: FORGE_URL });
    expect(view.status).toBe("ready");
    expect(view.skills.map((s: Json) => s.name)).toEqual(["forge-alpha", "forge-beta"]);
    const auditsBefore = await importedAudits();

    const result = await ok(apply(ana, view, ["forge-alpha"]));
    expect(result.outcome).toBe("created");
    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]).toMatchObject({ name: "forge-alpha", title: "forge-alpha" });
    alphaId = result.skills[0].skillId;

    const skill = (await su.query("select * from app.skills where id = $1", [alphaId])).rows[0] as Json;
    expect(skill).toMatchObject({
      scope: "personal",
      owner_user_id: anaId,
      name: "forge-alpha",
      outside_content: true,
      state: "active",
    });
    expect(skill.source).toEqual({ kind: "git", url: FORGE_URL, ref: "HEAD", commit: FAKE_FORGE_COMMIT });
    const versions = (await su.query("select * from app.skill_versions where skill_id = $1", [alphaId]))
      .rows as Json[];
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      seq: 1,
      origin: "import",
      outside_content: true,
      author_user_id: anaId,
    });
    expect(skill.stable_version_id).toBe(versions[0]?.id);
    const files = (
      await su.query(
        'select path, kind from app.skill_files where version_id = $1 order by path collate "C"',
        [versions[0]?.id],
      )
    ).rows;
    expect(files).toEqual([
      { path: "SKILL.md", kind: "text" },
      { path: "reference/notes.md", kind: "text" },
    ]);
    // Installed for Ana (a new personal skill is, D-04).
    expect(
      await count("app.skill_installs where skill_id = $1 and subject = 'user' and subject_id = $2", [
        alphaId,
        anaId,
      ]),
    ).toBe(1);
    // forge-beta was not chosen.
    expect(await count("app.skills where owner_user_id = $1 and name = 'forge-beta'", [anaId])).toBe(0);

    // One skill.imported row: ids, counts and the closed source kind only.
    expect(await importedAudits()).toBe(auditsBefore + 1);
    const audit = (
      await su.query("select * from app.audit_events where action = 'skill.imported' and resource_id = $1", [
        alphaId,
      ])
    ).rows[0] as Json;
    expect(audit.resource_type).toBe("skill");
    expect(Object.keys(audit.metadata).sort()).toEqual(
      ["bytes", "fileCount", "importId", "skillId", "sourceKind", "versionId"].sort(),
    );
    expect(audit.metadata).toMatchObject({
      importId: view.id,
      skillId: alphaId,
      sourceKind: "git",
      fileCount: 2,
    });
    const auditText = JSON.stringify(audit);
    for (const leak of [FORGE, "acme", "forge-alpha", "SKILL.md", "reference/", FAKE_FORGE_COMMIT]) {
      expect(auditText, leak).not.toContain(leak);
    }

    const after = await ok(ana.request("GET", `/api/v1/skill-imports/${view.id}`));
    SkillImportView.parse(after);
    expect(after.status).toBe("applied");
    expect(after.skills.find((s: Json) => s.name === "forge-alpha")?.appliedSkillId).toBe(alphaId);
    expect(after.skills.find((s: Json) => s.name === "forge-beta")?.appliedSkillId).toBeNull();
    expect((await importRow(view.id))?.applied_at).not.toBeNull();
    const events = (
      await su.query(
        "select stream_id, type, payload from app.stream_events where payload->>'importId' = $1 order by seq desc limit 1",
        [view.id],
      )
    ).rows as Json[];
    expect(events[0]).toEqual({
      stream_id: `user:${anaId}`,
      type: "skill_import.updated",
      payload: { importId: view.id },
    });
  });

  it("a stale preview hash is refused stale_preview", async () => {
    const view = await importZip(ana, anaId, ARCHIVE);
    const skillsBefore = await personalSkills(anaId);
    const auditsBefore = await importedAudits();

    const wrong = await apply(ana, view, ["brand-voice"], "0".repeat(64));
    expect(wrong.status).toBe(409);
    expect(codeOf(wrong)).toBe("stale_preview");

    // The Git import of the first test is already applied.
    const applied = (
      await su.query(
        "select id, preview_hash from app.skill_imports where owner_user_id = $1 and status = 'applied' limit 1",
        [anaId],
      )
    ).rows[0] as Json;
    const again = await ana.request("POST", `/api/v1/skill-imports/${applied.id}/apply`, {
      names: ["forge-beta"],
      previewHash: applied.preview_hash,
    });
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe("stale_preview");

    await su.query("update app.skill_imports set expires_at = now() - interval '1 minute' where id = $1", [
      view.id,
    ]);
    const expired = await apply(ana, view, ["brand-voice"]);
    expect(expired.status).toBe(409);
    expect(codeOf(expired)).toBe("stale_preview");

    expect(await personalSkills(anaId)).toBe(skillsBefore);
    expect(await importedAudits()).toBe(auditsBefore);
    expect((await importRow(view.id))?.status).toBe("ready");
  });

  it("apply decides skill.create again: a person whose Skills module was turned off after the preview gets 403 and nothing is written (security review)", async () => {
    const view = await importZip(ana, anaId, ARCHIVE);
    const skillsBefore = await personalSkills(anaId);
    const auditsBefore = await importedAudits();
    const off = (enabled: boolean) =>
      ok(
        sam.request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: null,
          subject: { kind: "user", userId: anaId },
          enabled,
        }),
      );
    await off(false);
    try {
      const denied = await apply(ana, view, ["brand-voice"]);
      expect(denied.status).toBe(403);
      expect(await personalSkills(anaId)).toBe(skillsBefore);
      expect(await importedAudits()).toBe(auditsBefore);
      expect((await importRow(view.id))?.status).toBe("ready");
    } finally {
      await off(true);
    }
  });

  it("blocked skills cannot be chosen", async () => {
    const view = await importZip(ana, anaId, ARCHIVE);
    expect(view.skills.find((s: Json) => s.name === "deploy-helper")?.status).toBe("blocked");
    const before = await personalSkills(anaId);
    for (const names of [["deploy-helper"], ["brand-voice", "deploy-helper"]]) {
      const res = await apply(ana, view, names);
      expect(res.status, names.join()).toBe(422);
      expect(codeOf(res)).toBe("skill_blocked_in_import");
    }
    // A name the preview does not hold.
    const unknown = await apply(ana, view, ["not-in-this-import"]);
    expect(unknown.status).toBe(400);
    expect(await personalSkills(anaId)).toBe(before);
    expect((await importRow(view.id))?.status).toBe("ready");
  });

  it("a name conflict requires a choice", async () => {
    const mine = randomUUID();
    await su.query(
      `insert into app.skills (id, organization_id, owner_user_id, scope, name, title)
       values ($1, $2, $3, 'personal', 'supplier-emails', 'Supplier emails')`,
      [mine, orgId, anaId],
    );
    const view = await importZip(ana, anaId, ARCHIVE);
    expect(view.skills.find((s: Json) => s.name === "supplier-emails")).toMatchObject({
      status: "conflict",
      conflictSkillId: mine,
    });
    const before = await personalSkills(anaId);
    const res = await apply(ana, view, ["supplier-emails", "brand-voice"]);
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe("name_conflict");
    expect(await personalSkills(anaId)).toBe(before);

    // Ana renames hers; a new import of the same archive applies it, the binary copied under the skill's own key.
    await su.query("update app.skills set name = 'supplier-emails-old' where id = $1", [mine]);
    const fresh = await importZip(ana, anaId, ARCHIVE);
    expect(fresh.skills.find((s: Json) => s.name === "supplier-emails")?.status).toBe("ok");
    const staged = await stagedKeys(fresh.id);
    expect(staged).toHaveLength(2);
    const result = await ok(apply(ana, fresh, ["supplier-emails", "brand-voice"]));
    expect(result.outcome).toBe("created");
    expect(result.skills.map((s: Json) => s.name).sort()).toEqual(["brand-voice", "supplier-emails"]);
    const supplierId = result.skills.find((s: Json) => s.name === "supplier-emails").skillId as string;

    const skill = (await su.query("select * from app.skills where id = $1", [supplierId])).rows[0] as Json;
    expect(skill.source).toEqual({ kind: "zip" });
    expect(skill.outside_content).toBe(true);
    const logo = (
      await su.query(
        `select f.kind, f.object_key, f.sha256 from app.skill_files f
           join app.skill_versions v on v.id = f.version_id
          where v.skill_id = $1 and f.path = 'assets/logo.png'`,
        [supplierId],
      )
    ).rows[0] as Json;
    expect(logo).toEqual({
      kind: "binary",
      object_key: skillObjectKey(orgId, supplierId, sha(PNG)),
      sha256: sha(PNG),
    });
    expect(await stack.built.storage?.head(logo.object_key)).toEqual({ size: PNG.byteLength });
    // The staged files are gone (rows and Garage objects); the items keep what they became.
    expect(
      await count(
        "app.skill_import_files where owner_user_id = $1 and item_id in (select id from app.skill_import_items where import_id = $2)",
        [anaId, fresh.id],
      ),
    ).toBe(0);
    for (const key of staged) expect(await stack.built.storage?.head(key)).toBeNull();
    expect(await importedAudits(supplierId)).toBe(1);
    const audit = (
      await su.query(
        "select metadata from app.audit_events where action = 'skill.imported' and resource_id = $1",
        [supplierId],
      )
    ).rows[0] as Json;
    expect(audit.metadata).toMatchObject({ sourceKind: "zip", fileCount: 2 });
  });

  it("the personal cap is checked before any write", async () => {
    const twoNew = writeZip([
      { path: "skills/cap-one/SKILL.md", bytes: text(skillMd("cap-one", "One.")) },
      { path: "skills/cap-two/SKILL.md", bytes: text(skillMd("cap-two", "Two.")) },
    ]);
    const view = await importZip(ana, anaId, twoNew);
    const have = await count(
      "app.skills where owner_user_id = $1 and scope = 'personal' and state = 'active'",
      [anaId],
    );
    const fillers = STORE_SKILL_LIMITS.personalSkills - 1 - have;
    await su.query(
      `insert into app.skills (organization_id, owner_user_id, scope, name, title)
       select $1, $2, 'personal', 'filler-' || g, 'Filler' from generate_series(1, $3::int) g`,
      [orgId, anaId, fillers],
    );
    try {
      const before = await personalSkills(anaId);
      const auditsBefore = await importedAudits();
      const res = await apply(ana, view, ["cap-one", "cap-two"]);
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe("skill_cap_reached");
      expect(await personalSkills(anaId)).toBe(before);
      expect(await importedAudits()).toBe(auditsBefore);
      expect((await importRow(view.id))?.status).toBe("ready");
    } finally {
      await su.query("delete from app.skills where owner_user_id = $1 and name like 'filler-%'", [anaId]);
    }
  });
});

describe("discard and today (D-29, R13)", () => {
  it("discard removes staged rows and objects", async () => {
    const view = await importZip(ana, anaId, ARCHIVE);
    const staged = await stagedKeys(view.id);
    expect(staged.length).toBeGreaterThan(0);
    for (const key of staged) expect(await stack.built.storage?.head(key)).not.toBeNull();

    const discarded = await ok(ana.request("POST", `/api/v1/skill-imports/${view.id}/discard`));
    SkillImportView.parse(discarded);
    expect(discarded.status).toBe("discarded");
    expect(discarded.skills).toEqual([]);
    expect(await count("app.skill_import_items where import_id = $1", [view.id])).toBe(0);
    expect(
      await count(
        "app.skill_import_files f where not exists (select 1 from app.skill_import_items i where i.id = f.item_id)",
        [],
      ),
    ).toBe(0);
    for (const key of staged) expect(await stack.built.storage?.head(key)).toBeNull();

    const twice = await ok(ana.request("POST", `/api/v1/skill-imports/${view.id}/discard`));
    expect(twice.status).toBe("discarded");
    const late = await apply(ana, view, ["brand-voice"]);
    expect(late.status).toBe(409);
    expect(codeOf(late)).toBe("stale_preview");

    // An applied import is not discarded.
    const applied = (
      await su.query(
        "select id from app.skill_imports where owner_user_id = $1 and status = 'applied' limit 1",
        [anaId],
      )
    ).rows[0] as Json;
    const no = await ana.request("POST", `/api/v1/skill-imports/${applied.id}/discard`);
    expect(no.status).toBe(409);
    expect(codeOf(no)).toBe("stale_preview");
    expect((await importRow(applied.id))?.status).toBe("applied");
  });

  it("GET /me/skill-imports/today answers the count", async () => {
    await freshDay(beaId);
    const first = await ok(
      bea.request("POST", "/api/v1/skill-imports", { source: "zip", filename: "a.zip", bytes: 10 }),
    );
    await ok(bea.request("POST", `/api/v1/skill-imports/${first.importId}/discard`));
    await ok(bea.request("POST", "/api/v1/skill-imports", { source: "zip", filename: "b.zip", bytes: 10 }));
    const today = await ok(bea.request("GET", "/api/v1/me/skill-imports/today"));
    expect(today).toEqual({
      count: 2,
      limit: STORE_SKILL_LIMITS.importsPerDay,
      allowedHosts: SITES,
      maxBytes: 20_971_520,
    });
  });

  it("other people and organizations are refused", async () => {
    const view = await importZip(ana, anaId, ARCHIVE);
    for (const [who, c] of [
      ["Mia", mia],
      ["Sam", sam],
      ["Leo", leo],
    ] as const) {
      const a = await apply(c, view, ["brand-voice"]);
      expect(a.status, `${who} apply`).toBe(404);
      expect(codeOf(a)).toBe("import_not_found");
      const d = await c.request("POST", `/api/v1/skill-imports/${view.id}/discard`);
      expect(d.status, `${who} discard`).toBe(404);
      expect(codeOf(d)).toBe("import_not_found");
    }
    expect((await importRow(view.id))?.status).toBe("ready");
    expect(await count("app.skill_import_items where import_id = $1", [view.id])).toBe(3);

    await freshDay(leoId);
    const leos = await ok(leo.request("GET", "/api/v1/me/skill-imports/today"));
    expect(leos).toMatchObject({ count: 0, limit: 5, allowedHosts: [...DEFAULT_CLONE_HOSTS] });
  });
});

describe("Update from source (D-51, D-58)", () => {
  it("?update=<skillId> re-imports from the stored ref and makes a new version only when computedHash changes", async () => {
    alternate = changedRepo;
    const auditsBefore = await importedAudits(alphaId);
    // The body's URL is ignored: the skill's stored source decides.
    const view = await importGit(ana, anaId, {
      url: "https://not-allowed.example/someone/else",
      updateSkillId: alphaId,
    });
    expect(view.status).toBe("ready");
    expect(view.updateSkillId).toBe(alphaId);
    expect(seen).toEqual([
      { method: "HEAD", path: "/acme/skills/archive/HEAD.zip" },
      { method: "GET", path: "/acme/skills/archive/HEAD.zip" },
    ]);
    const stored = await importRow(view.id);
    expect(stored).toMatchObject({
      url: FORGE_URL,
      ref: "HEAD",
      commit: NEW_COMMIT,
      update_skill_id: alphaId,
    });
    // The matching skill is the update's target (the page says "Saves a new version of your …"); the rest are not
    // part of this update.
    const alpha = view.skills.find((s: Json) => s.name === "forge-alpha");
    expect(alpha).toMatchObject({ status: "conflict", conflictSkillId: alphaId });
    expect(alpha.blockedBy).toBeUndefined();
    const beta = view.skills.find((s: Json) => s.name === "forge-beta");
    expect(beta).toMatchObject({ status: "blocked", conflictSkillId: null });
    expect(beta.blockedBy).toBeUndefined();

    // "other names in the archive are not part of the update"
    for (const names of [["forge-beta"], ["forge-alpha", "forge-beta"]]) {
      const res = await apply(ana, view, names);
      expect(res.status, names.join()).toBe(422);
      expect(codeOf(res)).toBe("skill_blocked_in_import");
    }
    expect(await count("app.skill_versions where skill_id = $1", [alphaId])).toBe(1);

    const result = await ok(apply(ana, view, ["forge-alpha"]));
    expect(result).toMatchObject({ outcome: "version", skillId: alphaId, seq: 2, semver: "1.0.1" });
    const versions = (
      await su.query("select * from app.skill_versions where skill_id = $1 order by seq", [alphaId])
    ).rows as Json[];
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({
      id: result.versionId,
      seq: 2,
      semver: "1.0.1",
      origin: "import",
      outside_content: true,
      changelog: "Updated from source",
    });
    expect(versions[1]?.manifest_sha256).not.toBe(versions[0]?.manifest_sha256);
    const skill = (await su.query("select * from app.skills where id = $1", [alphaId])).rows[0] as Json;
    expect(skill.source).toEqual({ kind: "git", url: FORGE_URL, ref: "HEAD", commit: NEW_COMMIT });
    expect(skill.stable_version_id).toBe(result.versionId);
    expect(skill.outside_content).toBe(true);
    expect(await importedAudits(alphaId)).toBe(auditsBefore + 1);
    const audit = (
      await su.query(
        "select metadata from app.audit_events where action = 'skill.imported' and resource_id = $1 and metadata->>'importId' = $2",
        [alphaId, view.id],
      )
    ).rows[0] as Json;
    expect(audit.metadata).toEqual({
      importId: view.id,
      skillId: alphaId,
      versionId: result.versionId,
      sourceKind: "git",
      fileCount: 2,
      bytes: expect.any(Number),
    });
    expect(JSON.stringify(audit)).not.toContain(NEW_COMMIT);
    expect((await importRow(view.id))?.status).toBe("applied");
    // The job payload stays ids only.
    const jobs = (
      await su.query(
        "select data from pgboss.job where name = 'skill_import.parse' and data->>'importId' = $1",
        [view.id],
      )
    ).rows as Json[];
    expect(jobs.map((j) => j.data)).toEqual([
      { organizationId: orgId, importId: view.id, ownerUserId: anaId },
    ]);
  });

  it("an unchanged source answers 'no changes' and writes nothing", async () => {
    alternate = changedRepo;
    const before = (await su.query("select updated_at from app.skills where id = $1", [alphaId]))
      .rows[0] as Json;
    const auditsBefore = await count("app.audit_events where organization_id = $1", [orgId]);
    const view = await importGit(ana, anaId, { updateSkillId: alphaId });
    expect(view.status).toBe("ready");
    const result = await ok(apply(ana, view, ["forge-alpha"]));
    expect(result).toEqual({ outcome: "unchanged", skillId: alphaId });
    expect(await count("app.skill_versions where skill_id = $1", [alphaId])).toBe(2);
    expect(await count("app.audit_events where organization_id = $1", [orgId])).toBe(auditsBefore);
    const after = (await su.query("select updated_at from app.skills where id = $1", [alphaId]))
      .rows[0] as Json;
    expect(new Date(after.updated_at).toISOString()).toBe(new Date(before.updated_at).toISOString());
    expect((await importRow(view.id))?.status).toBe("discarded");
    expect(await count("app.skill_import_items where import_id = $1", [view.id])).toBe(0);
  });

  it("only maintainers may update", async () => {
    // Bea reads Ana's skill (shared to use), but does not maintain it.
    await su.query(
      `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
       values ($1, $2, $3, 'use', $4)`,
      [orgId, alphaId, beaId, anaId],
    );
    const attempt = (c: TestClient, skillId: string, source: "git" | "zip" = "git") =>
      c.request(
        "POST",
        "/api/v1/skill-imports",
        source === "git"
          ? { source, updateSkillId: skillId }
          : { source, filename: "skills.zip", bytes: 100, updateSkillId: skillId },
      );
    const imports = () => count("app.skill_imports where update_skill_id is not null", []);
    const before = await imports();

    for (const [who, c, status, code] of [
      ["Mia", mia, 404, "skill_not_found"],
      ["Sam", sam, 404, "skill_not_found"],
      ["Bea", bea, 403, "skill_not_maintainer"],
    ] as const) {
      for (const source of ["git", "zip"] as const) {
        const res = await attempt(c, alphaId, source);
        expect(res.status, `${who} ${source}`).toBe(status);
        expect(codeOf(res), `${who} ${source}`).toBe(code);
      }
    }
    const leos = await attempt(leo, alphaId);
    expect(leos.status).toBe(404);
    expect(codeOf(leos)).toBe("skill_not_found");

    // A skill that was not imported has no source to update from.
    const plain = (
      await su.query("select id from app.skills where owner_user_id = $1 and name = 'supplier-emails-old'", [
        anaId,
      ])
    ).rows[0] as Json;
    await freshDay(anaId);
    const noSource = await attempt(ana, plain.id);
    expect(noSource.status).toBe(422);
    expect(codeOf(noSource)).toBe("skill_invalid");
    expect(await imports()).toBe(before);
    expect(seen).toEqual([]);
  });
});
