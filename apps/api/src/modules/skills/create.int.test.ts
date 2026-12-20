import { randomUUID } from "node:crypto";
import { skillManifestSha256 } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { fails, type Json, ok, type Res, type SkillsStack, startSkillsStack } from "../../testing-skills";
import { effectiveSkillsForUser } from "./access";

/**
 * 07.27-26 Task 1 (SKL-02, SKL-01; D-12, D-13, D-28, D-33, D-35; UI-SPEC R7, § 3): `POST /api/v1/skills`, a person's
 * new personal skill from the form. One call creates v1 (seq 1, 1.0.0, origin editor, stable at once) and installs it
 * for her; closed refusals (`skill_invalid`, `skill_name_taken`, `skill_name_reserved`, `skill_cap_reached`, 422
 * `skill_blocked` with `{ code, path, line }` and never the value); with `draftId` her agent's draft card closes as
 * saved through her own act (`approvals.applyOwn`), never anyone else's. Real PostgreSQL, Redis and pg-boss; drafts
 * staged through the real cell route.
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana and Mia (standard, Sales), Leo (organization B). Nova is Ana's personal
 * agent.
 */

const CELL_TOKEN = "ocw-test-cell-token-skills-create-0123456789abcdef";
const DESCRIPTION = "How we write to suppliers: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief. Name the order number.\n";
/** A test AWS-style access key, assembled at run time so no scanner reads this file as holding one. */
const SECRET = ["AKIA", "Q7LM2NP9RT4VX8BC"].join("");

let s: SkillsStack;
let novaId: string;
let chatId: string;

const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const create = (who: TestClient, body: Json) => who.request("POST", "/api/v1/skills", body) as Promise<Res>;
const form = (name: string, extra: Json = {}): Json => ({
  title: "Supplier emails",
  name,
  description: DESCRIPTION,
  body: BODY,
  ...extra,
});
const skillsOf = (owner: string, name: string) =>
  q("select * from app.skills where owner_user_id = $1 and name = $2", [owner, name]);

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** A delivered Nova turn in Ana's agent chat (the daily budget cleared first: this file runs several). */
async function novaTurn(): Promise<Json> {
  await finishFixtureTurns(s.stack, s.su, chatId);
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    s.ana.request("POST", `/api/v1/conversations/${chatId}/messages`, {
      body: `a skill please ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const rows = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${s.orgA}`, msg.id, novaId],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.payload as Json;
}

/** Nova drafts `name` for Ana through the real cell route; `tainted` marks the turn as having read outside content. */
async function stageDraft(name: string, opts: { tainted?: boolean } = {}) {
  const turn = await novaTurn();
  if (opts.tainted) {
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [turn.eventId]);
  }
  const res = await cell("/skills/draft", {
    eventId: turn.eventId,
    name,
    description: DESCRIPTION,
    body: BODY,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  return res.body as { draftId: string; messageId: string };
}

beforeAll(async () => {
  s = await startSkillsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  const nova = await ok(s.ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  const chat = await ok(
    s.ana.request("POST", `/api/v1/agents/${novaId}/chats`, {
      body: "Let's keep our supplier rules",
    }) as Promise<Res>,
  );
  chatId = chat.chat.id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("create from the form (D-13, R7)", () => {
  let skillId: string;

  it("POST /skills from title, name, description and body creates Ana's personal skill v1 and installs it", async () => {
    const res = await create(
      s.ana,
      form("supplier-emails", { allowedTools: "ocw_memory_save", license: "Apache-2.0" }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ skillId: expect.any(String) });
    skillId = res.body?.skillId as string;

    const rows = await skillsOf(s.anaId, "supplier-emails");
    expect(rows).toHaveLength(1);
    const skill = rows[0]!;
    expect(skill).toMatchObject({
      id: skillId,
      scope: "personal",
      owner_user_id: s.anaId,
      title: "Supplier emails",
      description: DESCRIPTION,
      state: "active",
      outside_content: false,
      candidate_version_id: null,
    });

    const versions = await q("select * from app.skill_versions where skill_id = $1", [skillId]);
    expect(versions).toHaveLength(1);
    const v1 = versions[0]!;
    expect(v1).toMatchObject({
      id: skill.stable_version_id,
      seq: 1,
      semver: "1.0.0",
      changelog: null,
      origin: "editor",
      author_user_id: s.anaId,
      author_agent_id: null,
      outside_content: false,
      file_count: 1,
    });
    expect(v1.frontmatter).toMatchObject({
      name: "supplier-emails",
      description: DESCRIPTION,
      allowedTools: "ocw_memory_save",
      license: "Apache-2.0",
    });

    const files = await q(
      "select path, kind, text, bytes, sha256 from app.skill_files where version_id = $1",
      [v1.id],
    );
    expect(files).toHaveLength(1);
    const md = files[0]!;
    expect(md).toMatchObject({ path: "SKILL.md", kind: "text" });
    expect(md.text).toMatch(/^---\nname: supplier-emails\ndescription: "How we write/u);
    expect(md.text).toContain('allowed-tools: "ocw_memory_save"');
    expect(md.text).toContain('license: "Apache-2.0"');
    expect(md.text.endsWith(`---\n\n${BODY}`)).toBe(true);
    const bytes = new TextEncoder().encode(md.text);
    expect(v1.manifest_sha256).toBe(await skillManifestSha256([{ path: "SKILL.md", bytes }]));

    const effective = await core().db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
      effectiveSkillsForUser(tx, { userId: s.anaId }),
    );
    expect(effective.find((e) => e.skillId === skillId)).toMatchObject({ reason: "installed" });

    const audits = await q(
      "select action, metadata from app.audit_events where resource_id = $1 and action like 'skill.%' order by occurred_at, id",
      [skillId],
    );
    expect(audits.map((a) => a.action).sort()).toEqual([
      "skill.created",
      "skill.installed",
      "skill.version_created",
    ]);
    expect(audits.find((a) => a.action === "skill.created")?.metadata).toMatchObject({
      skillId,
      versionId: v1.id,
      origin: "editor",
    });
    const text = JSON.stringify(audits);
    for (const word of ["supplier", "Supplier", "brief", "order number"]) expect(text).not.toContain(word);

    const page = await ok(s.ana.request("GET", `/api/v1/skills/${skillId}`) as Promise<Res>);
    expect(page).toMatchObject({ id: skillId, title: "Supplier emails" });
  });

  it("skill_name_taken, skill_name_reserved and skill_cap_reached", async () => {
    await fails(create(s.ana, form("supplier-emails")), 409, "skill_name_taken");
    // Mia may use the same name for herself.
    const mia = await create(s.mia, form("supplier-emails"));
    expect(mia.status, JSON.stringify(mia.body)).toBe(201);
    for (const reserved of ["about-ocw", "onboarding"]) {
      await fails(create(s.ana, form(reserved)), 409, "skill_name_reserved");
    }
    expect(await skillsOf(s.anaId, "about-ocw")).toEqual([]);

    // Invalid inputs are one closed code, never a validation dump.
    await fails(create(s.ana, form("Supplier")), 400, "skill_invalid");
    await fails(create(s.ana, form("supplier--emails")), 400, "skill_invalid");
    await fails(create(s.ana, { ...form("no-title"), title: "" }), 400, "skill_invalid");
    await fails(create(s.ana, { ...form("extra-key"), owner: s.miaId }), 400, "skill_invalid");
    const unknown = await fails(
      create(s.ana, form("unknown-tool", { allowedTools: "ocw_launch_rockets" })),
      422,
      "skill_blocked",
    );
    expect(unknown.error.details).toEqual({
      findings: [{ code: "allowed_tools_unknown", path: "SKILL.md", line: 4 }],
    });
    expect(await skillsOf(s.anaId, "unknown-tool")).toEqual([]);

    // The 101st active personal skill.
    const existing = Number(
      (
        await q("select count(*)::int as n from app.skills where owner_user_id = $1 and scope = 'personal'", [
          s.anaId,
        ])
      )[0]!.n,
    );
    await s.su.query(
      `insert into app.skills (organization_id, owner_user_id, scope, name, title, description)
       select $1, $2, 'personal', 'filler-' || g, 'Filler', 'Filler skill.' from generate_series(1, $3::int) g`,
      [s.orgA, s.anaId, 100 - existing],
    );
    try {
      await fails(create(s.ana, form("one-too-many")), 409, "skill_cap_reached");
      expect(await skillsOf(s.anaId, "one-too-many")).toEqual([]);
    } finally {
      await s.su.query("delete from app.skills where owner_user_id = $1 and name like 'filler-%'", [s.anaId]);
    }
  });

  it("a body with a secret answers 422 with findings {code, path, line} and no value", async () => {
    const auditsBefore = Number((await q("select count(*)::int as n from app.audit_events"))[0]!.n);
    const logsBefore = s.logs.length;
    const res = await create(
      s.ana,
      form("leaky-skill", { body: `# Leaky\n\nUse key ${SECRET} for the API.\n` }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toEqual({
      error: {
        code: "skill_blocked",
        message: expect.any(String),
        details: { findings: [{ code: "secret", path: "SKILL.md", line: 8 }] },
      },
    });
    const raw = JSON.stringify(res.body);
    for (const part of [SECRET, SECRET.slice(4), SECRET.slice(0, 12)]) expect(raw).not.toContain(part);
    expect(await skillsOf(s.anaId, "leaky-skill")).toEqual([]);
    const audits = await q(
      "select metadata from app.audit_events order by occurred_at desc, id desc limit $1",
      [
        Math.max(
          1,
          Number((await q("select count(*)::int as n from app.audit_events"))[0]!.n) - auditsBefore,
        ),
      ],
    );
    expect(JSON.stringify(audits)).not.toContain(SECRET.slice(4));
    expect(s.logs.slice(logsBefore).join("\n")).not.toContain(SECRET.slice(4));
  });

  it("isolation: Sam and Leo read no row of Ana's new skill", async () => {
    await fails(s.sam.request("GET", `/api/v1/skills/${skillId}`) as Promise<Res>, 404, "skill_not_found");
    await fails(s.leo.request("GET", `/api/v1/skills/${skillId}`) as Promise<Res>, 404, "skill_not_found");
    const seen = (organizationId: string, userId: string) =>
      core().db.withTenant({ organizationId, userId }, async (tx) => ({
        skills: (await tx.execute(sql`select id from app.skills where id = ${skillId}::uuid`)).rows.length,
        versions: (await tx.execute(sql`select id from app.skill_versions where skill_id = ${skillId}::uuid`))
          .rows.length,
        orgSkills: (await tx.execute(sql`select id from app.skills where organization_id = ${s.orgA}::uuid`))
          .rows.length,
      }));
    expect(await seen(s.orgA, s.samId)).toMatchObject({ skills: 0, versions: 0 });
    expect(await seen(s.orgB, s.leoId)).toEqual({ skills: 0, versions: 0, orgSkills: 0 });
  });

  it("without the skill.create grain (module access off for Mia in Sales) POST /skills answers 403", async () => {
    const setSkills = (enabled: boolean) =>
      ok(
        s.sam.request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: s.sales,
          subject: { kind: "user", userId: s.miaId },
          enabled,
        }) as Promise<Res>,
      );
    await setSkills(false);
    try {
      await fails(create(s.mia, form("not-allowed")), 403);
      expect(await skillsOf(s.miaId, "not-allowed")).toEqual([]);
    } finally {
      await setSkills(true);
    }
    expect((await create(s.mia, form("allowed-again"))).status).toBe(201);
  });
});

describe("create from an agent's draft (D-12, D-14, D-33)", () => {
  it("POST /skills with draftId closes the draft card as saved", async () => {
    const staged = await stageDraft("draft-notes");
    const draft = (await q("select * from app.skill_drafts where id = $1", [staged.draftId]))[0]!;
    const requestId = draft.approval_request_id as string;

    // Mia cannot use Ana's draft: the one 404, and nothing written.
    await fails(
      create(s.mia, form("draft-notes", { draftId: staged.draftId, title: "Draft notes" })),
      404,
      "skill_not_found",
    );
    expect(await skillsOf(s.miaId, "draft-notes")).toEqual([]);
    expect((await q("select status from app.approval_requests where id = $1", [requestId]))[0]).toEqual({
      status: "pending",
    });

    // Ana edits the fields and creates it herself.
    const res = await create(
      s.ana,
      form("draft-notes", { draftId: staged.draftId, title: "Draft notes", body: "# Edited\n\nMine now.\n" }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const skillId = res.body?.skillId as string;
    const v1 = (await q("select * from app.skill_versions where skill_id = $1", [skillId]))[0]!;
    expect(v1).toMatchObject({ seq: 1, semver: "1.0.0", origin: "editor", outside_content: false });

    expect((await q("select * from app.skill_drafts where id = $1", [staged.draftId]))[0]).toMatchObject({
      state: "saved",
      saved_version_id: v1.id,
    });
    expect(
      (await q("select status, decided_by from app.approval_requests where id = $1", [requestId]))[0],
    ).toEqual({ status: "applied", decided_by: s.anaId });
    const decided = await q(
      "select metadata from app.audit_events where action = 'approval.decided' and resource_id = $1",
      [requestId],
    );
    expect(decided).toHaveLength(1);
    expect(decided[0]!.metadata).toMatchObject({ outcome: "approved", selfApproved: true, edited: true });

    // The card says saved, for Ana only.
    const card = await ok(s.ana.request("GET", `/api/v1/cards/${staged.messageId}`) as Promise<Res>);
    // Saved through the form (UI-SPEC § 3, § 7): "Saved by you with changes".
    expect(card.skillDraft).toMatchObject({ state: "saved", mayDecide: false, decided: { edited: true } });

    // A draft used once cannot close a second skill.
    await fails(
      create(s.ana, form("draft-notes-again", { draftId: staged.draftId })),
      409,
      "skill_draft_stale",
    );
    expect(await skillsOf(s.anaId, "draft-notes-again")).toEqual([]);
  });

  it("a tainted draft's skill version carries outside_content", async () => {
    const staged = await stageDraft("outside-notes", { tainted: true });
    const res = await create(
      s.ana,
      form("outside-notes", { draftId: staged.draftId, title: "Outside notes" }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const skillId = res.body?.skillId as string;
    expect((await q("select outside_content from app.skills where id = $1", [skillId]))[0]).toEqual({
      outside_content: true,
    });
    expect(
      (await q("select outside_content from app.skill_versions where skill_id = $1", [skillId]))[0],
    ).toEqual({
      outside_content: true,
    });
    expect((await q("select state from app.skill_drafts where id = $1", [staged.draftId]))[0]).toEqual({
      state: "saved",
    });
  });

  it("a refusal with draftId writes nothing and leaves the card pending", async () => {
    const staged = await stageDraft("refused-notes");
    await fails(
      create(s.ana, form("refused-notes", { draftId: staged.draftId, body: `Key ${SECRET}\n` })),
      422,
      "skill_blocked",
    );
    await fails(create(s.ana, form("supplier-emails", { draftId: staged.draftId })), 409, "skill_name_taken");
    expect(await skillsOf(s.anaId, "refused-notes")).toEqual([]);
    expect((await q("select state from app.skill_drafts where id = $1", [staged.draftId]))[0]).toEqual({
      state: "pending",
    });
    const draft = (
      await q("select approval_request_id from app.skill_drafts where id = $1", [staged.draftId])
    )[0]!;
    expect(
      (await q("select status from app.approval_requests where id = $1", [draft.approval_request_id]))[0],
    ).toEqual({ status: "pending" });
  });
});
