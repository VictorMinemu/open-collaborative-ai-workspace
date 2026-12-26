import { createHash, randomUUID } from "node:crypto";
import { prepareSkillVersion, skillManifestSha256 } from "@ocw/contracts";
import { startFixtureTemplateDatabase } from "@ocw/db/testing";
import pg from "pg";
import { expect } from "vitest";
import { sha256Hex } from "./lib/crypto";
import { createPermissionService } from "./modules/organization";
import {
  type Catalog,
  type CatalogSkill,
  type CatalogSyncCounts,
  handleCatalogSync,
  KNOWN_OCW_TOOLS,
} from "./modules/skills";
import {
  canUseFixtureTemplate,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "./testing";
import { startTestStorage, type TestStorage } from "./testing-storage";

/**
 * Shared fixture of the 07.27 skills integration tests (07.27-06): the full API on real PostgreSQL + Redis (and, when
 * asked, a throwaway Garage), the phase's personas and the seed helpers every later skills test uses.
 *
 * Personas (outline § 0): organization A: **Sam** (admin, the setup user), **Ana** (standard, member of **Sales**),
 * **Mia** (standard, member of Sales), **Lia** (standard, lead of Sales, not of **Finance**); organization B: **Leo**
 * (its admin). Canary skills (`seedCanarySkills`): `canary-personal` (Ana's personal, installed for Ana),
 * `canary-team` (Sales, required for Sales), `canary-company` (company, required for the company); each `SKILL.md`
 * carries its own fixed token (`canaryTokenOf`), so audience tests assert presence and absence by token.
 *
 * Seeds are written through the superuser client (RLS does not apply to it), never through the API's own paths, so a
 * test of a helper never depends on another plan's write path.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
export type Json = Record<string, any>;
export type Res = { status: number; body: Json | null };

export async function ok(res: Promise<Res> | Res, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

export async function fails(res: Promise<Res> | Res, status: number, code?: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  if (code) expect((r.body?.error as Json | undefined)?.code, JSON.stringify(r.body)).toBe(code);
  return r.body as Json;
}

export interface SkillsStack {
  stack: TestStack;
  su: pg.Client;
  /** The throwaway Garage (`startSkillsStack({ storage: true })`), else null. */
  storage: TestStorage | null;
  orgA: string;
  orgB: string;
  sam: TestClient;
  ana: TestClient;
  mia: TestClient;
  lia: TestClient;
  leo: TestClient;
  samId: string;
  anaId: string;
  miaId: string;
  liaId: string;
  leoId: string;
  /** Unit Sales (team, top level): Ana and Mia members, Lia its lead. */
  sales: string;
  /** Unit Finance (team, top level): nobody of the personas. */
  finance: string;
  logs: string[];
  stop(): Promise<void>;
}

interface SkillsTemplateMeta {
  authSecret: string;
  encryptionKey: string;
  orgA: string;
  orgB: string;
  samId: string;
  anaId: string;
  miaId: string;
  liaId: string;
  leoId: string;
  sales: string;
  finance: string;
  cookies: Record<"sam" | "ana" | "mia" | "lia" | "leo", [string, string][]>;
}

/** The personas' organizations, people and units on a fresh stack (see the file header). */
export async function startSkillsStack(
  opts: { storage?: boolean; env?: Record<string, string>; logLevel?: string } = {},
): Promise<SkillsStack> {
  const storage = opts.storage ? await startTestStorage() : null;
  const logs: string[] = [];
  const canUseTemplate = canUseFixtureTemplate({ env: opts.env });
  const templated = canUseTemplate
    ? await startFixtureTemplateDatabase<SkillsTemplateMeta>("skills", async (tplDb) => {
        const seedStack = await startTestStack({
          db: tplDb,
          env: { OCW_MODEL_PROVIDER: "mock", LOG_LEVEL: "silent" },
        });
        const su = new pg.Client({ connectionString: seedStack.db.superuserUrl });
        await su.connect();
        try {
          const seeded = await prepare(seedStack, su, null, []);
          return {
            authSecret: seedStack.env.BETTER_AUTH_SECRET,
            encryptionKey: seedStack.env.OCW_ENCRYPTION_KEY,
            orgA: seeded.orgA,
            orgB: seeded.orgB,
            samId: seeded.samId,
            anaId: seeded.anaId,
            miaId: seeded.miaId,
            liaId: seeded.liaId,
            leoId: seeded.leoId,
            sales: seeded.sales,
            finance: seeded.finance,
            cookies: {
              sam: [...seeded.sam.cookies.entries()],
              ana: [...seeded.ana.cookies.entries()],
              mia: [...seeded.mia.cookies.entries()],
              lia: [...seeded.lia.cookies.entries()],
              leo: [...seeded.leo.cookies.entries()],
            },
          };
        } finally {
          await su.end();
          await seedStack.stop();
        }
      })
    : undefined;

  if (templated) {
    const { db, meta } = templated;
    let stack: TestStack;
    try {
      stack = await startTestStack({
        db,
        env: {
          BETTER_AUTH_SECRET: meta.authSecret,
          OCW_ENCRYPTION_KEY: meta.encryptionKey,
          OCW_MODEL_PROVIDER: "mock",
          LOG_LEVEL: opts.logLevel ?? "info",
          ...(storage?.env ?? {}),
          ...opts.env,
        },
        logStream: { write: (line: string) => void logs.push(line) },
      });
    } catch (err) {
      await db.stop().catch(() => {});
      await storage?.stop();
      throw err;
    }
    const su = new pg.Client({ connectionString: stack.db.superuserUrl });
    try {
      await su.connect();
    } catch (err) {
      try {
        await stack.stop();
      } finally {
        await storage?.stop();
      }
      throw err;
    }
    const client = (key: keyof SkillsTemplateMeta["cookies"]) =>
      new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL, meta.cookies[key]);
    return {
      stack,
      su,
      storage,
      orgA: meta.orgA,
      orgB: meta.orgB,
      sam: client("sam"),
      ana: client("ana"),
      mia: client("mia"),
      lia: client("lia"),
      leo: client("leo"),
      samId: meta.samId,
      anaId: meta.anaId,
      miaId: meta.miaId,
      liaId: meta.liaId,
      leoId: meta.leoId,
      sales: meta.sales,
      finance: meta.finance,
      logs,
      async stop() {
        await su.end().catch(() => {});
        try {
          await stack.stop();
        } finally {
          await storage?.stop();
        }
      },
    };
  }

  let stack: TestStack;
  try {
    stack = await startTestStack({
      env: {
        OCW_MODEL_PROVIDER: "mock",
        LOG_LEVEL: opts.logLevel ?? "info",
        ...(storage?.env ?? {}),
        ...opts.env,
      },
      logStream: { write: (line: string) => void logs.push(line) },
    });
  } catch (err) {
    await storage?.stop();
    throw err;
  }
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  try {
    await su.connect();
    return await prepare(stack, su, storage, logs);
  } catch (err) {
    await su.end().catch(() => {});
    try {
      await stack.stop();
    } finally {
      await storage?.stop();
    }
    throw err;
  }
}

async function prepare(
  stack: TestStack,
  su: pg.Client,
  storage: TestStorage | null,
  logs: string[],
): Promise<SkillsStack> {
  const sam = new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
  const setup = await ok(
    sam.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Sam Admin",
      email: "sam-skills@example.test",
      password: "correct-horse-battery",
      orgName: "Skills Co",
    }) as Promise<Res>,
  );
  const orgA = setup.organization.id as string;
  const samId = setup.user.id as string;
  const joinAs = async (email: string, name: string) => {
    const inv = await ok(
      sam.request("POST", "/api/v1/invitations", { email, role: "standard" }) as Promise<Res>,
    );
    const c = new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
    const acc = await ok(
      c.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
        name,
        password: "another-long-password",
      }) as Promise<Res>,
    );
    return [c, acc.user.id as string] as const;
  };
  const [ana, anaId] = await joinAs("ana-skills@example.test", "Ana Sales");
  const [mia, miaId] = await joinAs("mia-skills@example.test", "Mia Sales");
  const [lia, liaId] = await joinAs("lia-skills@example.test", "Lia Lead");
  const [leo, leoId] = await joinAs("leo-skills@example.test", "Leo Other");

  // Organization B: Leo moves into his own organization as its admin.
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Co', $2)", [
    orgB,
    `other-${orgB}`,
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

  const sales = await seedUnit(su, { org: orgA, name: "Sales", createdBy: samId });
  const finance = await seedUnit(su, { org: orgA, name: "Finance", createdBy: samId });
  await seedMembership(su, { org: orgA, unitId: sales, userId: anaId });
  await seedMembership(su, { org: orgA, unitId: sales, userId: miaId });
  await seedMembership(su, { org: orgA, unitId: sales, userId: liaId, role: "lead" });

  return {
    stack,
    su,
    storage,
    orgA,
    orgB,
    sam,
    ana,
    mia,
    lia,
    leo,
    samId,
    anaId,
    miaId,
    liaId,
    leoId,
    sales,
    finance,
    logs,
    async stop() {
      await su.end().catch(() => {});
      try {
        await stack.stop();
      } finally {
        await storage?.stop();
      }
    },
  };
}

/** A unit (a team at the top level by default) with its path; the handle comes from the table's own trigger. */
export async function seedUnit(
  su: pg.Client,
  p: {
    org: string;
    name: string;
    kind?: "department" | "team" | "project";
    parentId?: string;
    createdBy?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const parentPath = p.parentId
    ? ((await su.query("select path from app.org_units where id = $1", [p.parentId])).rows[0]
        ?.path as string[])
    : [];
  await su.query(
    `insert into app.org_units (id, organization_id, parent_id, kind, name, path, created_by)
     values ($1, $2, $3, $4, $5, $6::uuid[], $7)`,
    [id, p.org, p.parentId ?? null, p.kind ?? "team", p.name, [...parentPath, id], p.createdBy ?? null],
  );
  return id;
}

/** A direct membership of `unitId` (a member by default). */
export async function seedMembership(
  su: pg.Client,
  p: { org: string; unitId: string; userId: string; role?: "member" | "lead" },
): Promise<void> {
  await su.query(
    "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, $4)",
    [p.org, p.unitId, p.userId, p.role ?? "member"],
  );
}

/** One text file of a seeded version (a scope-relative `SkillPath`). */
export interface SeedSkillFile {
  path: string;
  text: string;
}

export interface SeededSkill {
  skillId: string;
  /** The skill's one version (seq 1, `1.0.0`), its stable pointer. */
  versionId: string;
  name: string;
  manifestSha256: string;
  /** The install row `install` asked for, else null. */
  installId: string | null;
}

/**
 * A skill with one stable version and its files, written through the superuser client: the skill row, version 1 (its
 * manifest hashed with contracts `skillManifestSha256`, so it equals what the store computes), one `skill_files` row per
 * file, the stable pointer and, when asked, one install (a user or agent install is never mandatory; a unit, org or
 * project install always is). Without `files`, the version holds one `SKILL.md` built from `name`, `description`, `body`.
 */
export async function seedSkill(
  su: pg.Client,
  p: {
    org: string;
    ownerUserId: string;
    scope: "personal" | "unit" | "org" | "project";
    /** The unit (or project unit) of a `unit` / `project` skill. */
    unitId?: string;
    name: string;
    title?: string;
    description?: string;
    body?: string;
    files?: SeedSkillFile[];
    outsideContent?: boolean;
    install?: {
      subject: "user" | "agent" | "unit" | "org" | "project";
      subjectId: string | null;
      mandatory: boolean;
    };
  },
): Promise<SeededSkill> {
  const description = p.description ?? `Seeded skill ${p.name}.`;
  const files = p.files ?? [
    { path: "SKILL.md", text: skillMd({ name: p.name, description, body: p.body ?? `# ${p.name}\n` }) },
  ];
  const encoder = new TextEncoder();
  const encoded = files.map((f) => ({ path: f.path, text: f.text, bytes: encoder.encode(f.text) }));
  const manifestSha256 = await skillManifestSha256(encoded.map((f) => ({ path: f.path, bytes: f.bytes })));
  const totalBytes = encoded.reduce((n, f) => n + f.bytes.byteLength, 0);
  const outside = p.outsideContent ?? false;

  const skillId = (
    await su.query(
      `insert into app.skills
         (organization_id, owner_user_id, scope, scope_unit_id, name, title, description, state, outside_content)
       values ($1, $2, $3, $4, $5, $6, $7, 'active', $8) returning id`,
      [p.org, p.ownerUserId, p.scope, p.unitId ?? null, p.name, p.title ?? p.name, description, outside],
    )
  ).rows[0].id as string;
  const versionId = (
    await su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, 1, '1.0.0', null, $3, $4::jsonb, $5, 'editor', $6, '[]'::jsonb, $7, $8) returning id`,
      [
        p.org,
        skillId,
        manifestSha256,
        JSON.stringify({ name: p.name, description }),
        p.ownerUserId,
        outside,
        encoded.length,
        totalBytes,
      ],
    )
  ).rows[0].id as string;
  for (const f of encoded) {
    await su.query(
      `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
       values ($1, $2, $3, 'text', $4, null, $5, $6)`,
      [
        p.org,
        versionId,
        f.path,
        f.text,
        f.bytes.byteLength,
        createHash("sha256").update(f.bytes).digest("hex"),
      ],
    );
  }
  await su.query("update app.skills set stable_version_id = $1 where id = $2", [versionId, skillId]);
  const installId = p.install
    ? ((
        await su.query(
          `insert into app.skill_installs
             (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
           values ($1, $2, $3, $4, 'stable', null, $5, $6) returning id`,
          [p.org, skillId, p.install.subject, p.install.subjectId, p.install.mandatory, p.ownerUserId],
        )
      ).rows[0].id as string)
    : null;
  return { skillId, versionId, name: p.name, manifestSha256, installId };
}

/** A `SKILL.md` with the two required frontmatter keys and `body`. */
export function skillMd(p: { name: string; description: string; body: string }): string {
  return `---\nname: ${p.name}\ndescription: ${p.description}\n---\n\n${p.body}`;
}

/**
 * The fixed token a canary skill's `SKILL.md` carries (`canary-personal` → `CANARY-PERSONAL-<16 hex>`): the same for a
 * name in every run, so a test searches a turn payload for it without reading the seed back.
 */
export function canaryTokenOf(name: string): string {
  const label = name.replace(/^canary-/u, "").toUpperCase();
  return `CANARY-${label}-${sha256Hex(`ocw-07.27-canary:${name}`).slice(0, 16)}`;
}

export interface CanarySkills {
  personal: SeededSkill;
  team: SeededSkill;
  company: SeededSkill;
}

/**
 * The three canary skills of the audience tests (outline § 0): `canary-personal` (Ana's personal, installed for Ana),
 * `canary-team` (a Sales skill, required for Sales) and `canary-company` (a company skill, required for the company).
 * Ana publishes the two shared ones. Each `SKILL.md` body carries `canaryTokenOf(name)`.
 */
export async function seedCanarySkills(
  su: pg.Client,
  p: { org: string; ana: string; sales: string },
): Promise<CanarySkills> {
  const canary = (name: string, what: string) => ({
    name,
    description: `Canary ${what} skill for audience tests.`,
    body: `# ${name}\n\nToken: ${canaryTokenOf(name)}\n`,
  });
  const personal = await seedSkill(su, {
    org: p.org,
    ownerUserId: p.ana,
    scope: "personal",
    ...canary("canary-personal", "personal"),
    install: { subject: "user", subjectId: p.ana, mandatory: false },
  });
  const team = await seedSkill(su, {
    org: p.org,
    ownerUserId: p.ana,
    scope: "unit",
    unitId: p.sales,
    ...canary("canary-team", "team"),
    install: { subject: "unit", subjectId: p.sales, mandatory: true },
  });
  const company = await seedSkill(su, {
    org: p.org,
    ownerUserId: p.ana,
    scope: "org",
    ...canary("canary-company", "company"),
    install: { subject: "org", subjectId: null, mandatory: true },
  });
  return { personal, team, company };
}

/**
 * Phase 07.45-01: runs the catalog sync for `organizationId`. Without `catalog` it goes the production way: the
 * `skills.catalog_sync` job sent through `jobs.sendInTx` in a user-less tenant transaction, then the queue drained (the
 * workers are off in tests). With `catalog` (a test simulating another build) it calls the handler directly with it and
 * answers its counts.
 */
export async function syncCatalogFor(
  s: SkillsStack,
  organizationId: string,
  catalog?: Catalog,
): Promise<CatalogSyncCounts | null> {
  const { built } = s.stack;
  const { core } = built;
  if (catalog) {
    const ctx = {
      core,
      perms: createPermissionService(core),
      approvals: built.approvals,
      storage: built.storage,
    };
    return handleCatalogSync(ctx, { organizationId }, catalog);
  }
  await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "skills.catalog_sync", { organizationId }),
  );
  expect(await core.jobs.drain("skills.catalog_sync")).toBeGreaterThanOrEqual(1);
  return null;
}

/**
 * Phase 07.45-03: another build's catalog, derived from `base` (the real one): `change` gives a skill's new `SKILL.md`
 * text (its other files stay), re-prepared through the store's own `prepareSkillVersion` with the store's known tools
 * (as `catalog.ts` does, so the manifest hash is the one the store computes); `drop` leaves skills out (and out of the
 * packs). The build hash is recomputed over the result, so a test passes it to `syncCatalogFor` as a different build.
 */
export async function catalogVariant(
  base: Catalog,
  p: { change?: Record<string, string>; drop?: readonly string[] },
): Promise<Catalog> {
  const drop = new Set(p.drop ?? []);
  const skills = new Map<string, CatalogSkill>();
  for (const [name, skill] of base.skills) {
    if (drop.has(name)) continue;
    const text = p.change?.[name];
    if (text === undefined) {
      skills.set(name, skill);
      continue;
    }
    const files = skill.files.map((f) =>
      f.path === "SKILL.md"
        ? { path: f.path, kind: "text" as const, text }
        : f.kind === "text"
          ? { path: f.path, kind: "text" as const, text: f.text ?? "" }
          : { path: f.path, kind: "binary" as const, bytes: f.bytes },
    );
    const prepared = await prepareSkillVersion(files, { knownOcwTools: KNOWN_OCW_TOOLS });
    if (!prepared.ok || prepared.blocked) throw new Error(`catalogVariant: ${name} does not prepare`);
    const title = /^# (.+)$/mu.exec(prepared.body)?.[1]?.trim() ?? skill.title;
    // The folder loader's frontmatter carries `version` (catalog.ts reads it there); read it the same way here.
    const version = /^---\n[\s\S]*?^version: *(\S+) *$/mu.exec(text)?.[1];
    skills.set(name, {
      name,
      title,
      description: prepared.frontmatter.description,
      semver: version ?? skill.semver,
      manifestSha256: prepared.manifestSha256,
      frontmatter: prepared.frontmatter,
      files: prepared.files,
      findings: prepared.findings,
    });
  }
  const packs = base.packs
    .map((pack) => ({ ...pack, skills: pack.skills.filter((n) => !drop.has(n)) }))
    .filter((pack) => pack.skills.length > 0);
  const hash = createHash("sha256");
  for (const name of [...skills.keys()].sort()) hash.update(`${name}:${skills.get(name)?.manifestSha256}\n`);
  hash.update(JSON.stringify(packs));
  const byId = new Map(packs.map((pk) => [pk.id, pk]));
  return {
    buildHash: hash.digest("hex"),
    skills,
    packs,
    pack: (id) => byId.get(id),
    packsOf: (name) => packs.filter((pk) => pk.skills.includes(name)),
  };
}
