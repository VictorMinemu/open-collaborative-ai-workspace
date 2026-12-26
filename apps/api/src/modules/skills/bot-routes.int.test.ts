import { randomUUID } from "node:crypto";
import { BotSkillCandidate, BotSkillsView, STORE_SKILL_LIMITS } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import {
  type CanarySkills,
  fails,
  type Json,
  ok,
  type Res,
  type SeededSkill,
  type SkillsStack,
  seedCanarySkills,
  seedSkill,
  startSkillsStack,
} from "../../testing-skills";

/**
 * 07.27-29 Task 3 (SKL-03, R14; D-17, D-22, D-37, D-58): a team bot's skills, from the people who configure it.
 * `GET /agents/:id/skills` (required and installed, `canConfigure`), `GET …/candidates?q=` (with closed reasons),
 * `POST`, `PATCH` and `DELETE …/:skillId` through the 07.27-06 install helpers, after the bot rule (`bot.read` hides,
 * `bot.configure` decides writes) and the D-58 scope rule (company skills, or unit skills whose unit covers the bot's).
 * Real PostgreSQL; a delivered turn proves the bot's next turn lists what was installed.
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana and Mia (Sales members), Lia (Sales lead), Leo (organization B). Bots:
 * Finanzas (a team bot of Finance), Herald (a team bot of Sales), Plaza (an organization-wide team bot) and Nova (Ana's
 * personal agent). Canary skills: canary-personal (Ana's), canary-team (required for Sales), canary-company (required
 * for the company); plus fin-company (a company skill to install), sales-extra (a Sales skill), sam-notes (Sam's
 * personal skill) and fin-flagged (a company skill whose stable version came from outside content).
 */

const CELL_TOKEN = "ocw-test-cell-token-bot-skills-0123456789abcdef";

let s: SkillsStack;
let canaries: CanarySkills;
let finanzas: string;
let herald: string;
let plaza: string;
let novaId: string;
let finCompany: SeededSkill;
let salesExtra: SeededSkill;
let samNotes: SeededSkill;
let finFlagged: SeededSkill;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const view = (who: TestClient, agentId: string) => who.request("GET", `/api/v1/agents/${agentId}/skills`);
const candidates = (who: TestClient, agentId: string, term: string) =>
  who.request("GET", `/api/v1/agents/${agentId}/skills/candidates?q=${encodeURIComponent(term)}`);
const install = (who: TestClient, agentId: string, skillId: string, extra: Json = {}) =>
  who.request("POST", `/api/v1/agents/${agentId}/skills`, { skillId, ...extra });
const patch = (who: TestClient, agentId: string, skillId: string, body: Json) =>
  who.request("PATCH", `/api/v1/agents/${agentId}/skills/${skillId}`, body);
const remove = (who: TestClient, agentId: string, skillId: string) =>
  who.request("DELETE", `/api/v1/agents/${agentId}/skills/${skillId}`);
const installRows = (agentId: string) =>
  q(
    "select skill_id, channel, mandatory from app.skill_installs where subject = 'agent' and subject_id = $1",
    [agentId],
  );

async function teamBot(name: string, unitId?: string): Promise<string> {
  return (
    await ok(
      s.sam.request("POST", "/api/v1/agents", {
        name,
        username: `${name.toLowerCase()}${randomUUID().slice(0, 6)}`,
        instructions: `You are ${name}.`,
        modelProvider: "mock",
        modelId: "mock-1",
        ...(unitId ? { unitId } : {}),
      }) as Promise<Res>,
    )
  ).id as string;
}

/** Sam's DM with `agentId`, then the bot's delivered turn for Sam's message there. */
async function samTurnWith(agentId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const dm = (
    await ok(
      s.sam.request("POST", "/api/v1/dms", {
        participants: [{ kind: "agent", id: agentId }],
      }) as Promise<Res>,
    )
  ).id as string;
  await finishFixtureTurns(s.stack, s.su, dm);
  const msg = await ok(
    s.sam.request("POST", `/api/v1/conversations/${dm}/messages`, {
      body: `which skills? ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const rows = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${s.orgA}`, msg.id, agentId],
  );
  expect(rows, "one delivered turn").toHaveLength(1);
  return rows[0]!.payload as Json;
}

beforeAll(async () => {
  s = await startSkillsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  finanzas = await teamBot("Finanzas", s.finance);
  herald = await teamBot("Herald", s.sales);
  plaza = await teamBot("Plaza");
  novaId = (await ok(s.ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>))
    .agent.id as string;

  finCompany = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "org",
    name: "fin-company",
  });
  salesExtra = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "unit",
    unitId: s.sales,
    name: "sales-extra",
  });
  samNotes = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "personal",
    name: "sam-notes",
  });
  finFlagged = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "org",
    name: "fin-flagged",
    outsideContent: true,
  });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("installing on a team bot (D-17, D-22)", () => {
  it("Sam installs canary-company on Finanzas; Finanzas's turns list it", async () => {
    // canary-company is already required for the whole company (so it is on Finanzas without an install): the
    // install case uses fin-company, a company skill nobody requires.
    const body = await ok(install(s.sam, finanzas, finCompany.skillId) as Promise<Res>);
    expect(BotSkillsView.safeParse(body).success).toBe(true);
    expect((body.installed as Json[]).map((x) => x.name)).toEqual(["fin-company"]);
    expect(await installRows(finanzas)).toEqual([
      { skill_id: finCompany.skillId, channel: "stable", mandatory: false },
    ]);
    const [audit] = await q(
      "select actor_id, metadata from app.audit_events where action = 'skill.installed' and metadata->>'subjectId' = $1",
      [finanzas],
    );
    expect(audit).toEqual({
      actor_id: s.samId,
      metadata: {
        skillId: finCompany.skillId,
        subject: "agent",
        subjectId: finanzas,
        channel: "stable",
        versionId: null,
      },
    });
    expect(JSON.stringify(audit)).not.toContain("fin-company");

    const ev = await samTurnWith(finanzas);
    const names = (ev.turn.skills as Json[]).map((x) => x.name);
    expect(names).toContain("fin-company");
    expect(names).toContain("canary-company");
    // Finanzas is Finance's bot: Sales' required skill is not its.
    expect(names).not.toContain("canary-team");
  });

  it("a personal skill or a unit skill whose unit does not cover every unit of the bot is refused skill_bot_scope (D-58)", async () => {
    await fails(install(s.sam, finanzas, samNotes.skillId) as Promise<Res>, 409, "skill_bot_scope");
    // Ana's personal skill is not even readable by Sam: the same 404 as an unknown id.
    await fails(install(s.sam, finanzas, canaries.personal.skillId) as Promise<Res>, 404, "skill_not_found");
    await fails(install(s.sam, finanzas, randomUUID()) as Promise<Res>, 404, "skill_not_found");
    await fails(install(s.sam, finanzas, salesExtra.skillId) as Promise<Res>, 409, "skill_bot_scope");
    await fails(install(s.sam, plaza, salesExtra.skillId) as Promise<Res>, 409, "skill_bot_scope");
    // A personal agent takes no installs (its skills are its owner's), even from its owner.
    await fails(install(s.ana, novaId, canaries.personal.skillId) as Promise<Res>, 409, "skill_bot_scope");
    await fails(install(s.ana, novaId, finCompany.skillId) as Promise<Res>, 409, "skill_bot_scope");
    expect(await installRows(plaza)).toEqual([]);
    expect(await installRows(novaId)).toEqual([]);

    // The Sales skill on the Sales bot is fine.
    const body = await ok(install(s.sam, herald, salesExtra.skillId) as Promise<Res>);
    expect((body.installed as Json[]).map((x) => x.name)).toEqual(["sales-extra"]);
    expect((await samTurnWith(herald)).turn.skills.map((x: Json) => x.name)).toContain("sales-extra");
  });

  it("a person without bot.configure is refused", async () => {
    const before = await installRows(finanzas);
    // Mia is not in Finance, so she does not read Finance's bot: the one 404. On Herald (Sales) she reads but may not
    // configure: 403.
    await fails(install(s.mia, finanzas, finCompany.skillId) as Promise<Res>, 404, "agent_not_found");
    await fails(install(s.mia, herald, finCompany.skillId) as Promise<Res>, 403, "not_allowed");
    await fails(
      patch(s.mia, herald, salesExtra.skillId, {
        channel: "candidate",
        pinnedVersionId: null,
      }) as Promise<Res>,
      403,
      "not_allowed",
    );
    await fails(remove(s.mia, herald, salesExtra.skillId) as Promise<Res>, 403, "not_allowed");
    await fails(candidates(s.mia, herald, "canary") as Promise<Res>, 403, "not_allowed");
    expect(await installRows(finanzas)).toEqual(before);
    expect((await installRows(herald)).map((r) => r.skill_id)).toEqual([salesExtra.skillId]);
  });
});

describe("the bot's skills view and candidates (UI-SPEC § 9)", () => {
  it("GET /agents/:id/skills lists required and installed with canConfigure; candidates carry refusal reasons", async () => {
    const sam = await ok(view(s.sam, finanzas) as Promise<Res>);
    expect(BotSkillsView.safeParse(sam).success).toBe(true);
    expect(sam).toMatchObject({ agentId: finanzas, personal: false, canConfigure: true, installedCount: 1 });
    expect(sam.required).toEqual([
      {
        skillId: canaries.company.skillId,
        name: "canary-company",
        title: "canary-company",
        scope: { kind: "company" },
        requiredBy: { kind: "org" },
        version: { seq: 1, version: "1.0.0" },
      },
    ]);
    expect(sam.installed).toEqual([
      {
        skillId: finCompany.skillId,
        name: "fin-company",
        title: "fin-company",
        scope: { kind: "company" },
        channel: "stable",
        pinnedVersion: null,
        archived: false,
      },
    ]);

    // Herald (Sales): Sales' required skill names its unit; Mia reads it without the right to configure.
    const mia = await ok(view(s.mia, herald) as Promise<Res>);
    expect(mia.canConfigure).toBe(false);
    expect((mia.required as Json[]).map((x) => [x.name, x.requiredBy])).toEqual([
      ["canary-company", { kind: "org" }],
      ["canary-team", { kind: "unit", unitId: s.sales, unitName: "Sales" }],
    ]);
    expect((mia.installed as Json[]).map((x) => x.name)).toEqual(["sales-extra"]);

    // A personal agent: its owner's skills in use, no lists.
    const nova = await ok(view(s.ana, novaId) as Promise<Res>);
    expect(nova).toMatchObject({
      personal: true,
      canConfigure: true,
      required: [],
      installed: [],
      installedCount: 0,
    });
    expect(nova.inUse).toBe(3);
    await fails(view(s.mia, novaId) as Promise<Res>, 404, "agent_not_found");

    // Candidates for Finanzas, as Sam reads them.
    const reasons = async (term: string) =>
      Object.fromEntries(
        ((await ok(candidates(s.sam, finanzas, term) as Promise<Res>)) as unknown as Json[]).map((c) => {
          expect(BotSkillCandidate.safeParse(c).success).toBe(true);
          return [c.name, c.reason ?? (c.canInstall ? "ok" : "no")];
        }),
      );
    expect(await reasons("canary")).toEqual({
      "canary-company": "already_installed",
      "canary-team": "audience_too_wide",
    });
    expect(await reasons("sam-notes")).toEqual({ "sam-notes": "personal_scope" });
    expect(await reasons("fin-")).toEqual({
      "fin-company": "already_installed",
      "fin-flagged": "outside_content",
    });
    expect(await reasons("sales-extra")).toEqual({ "sales-extra": "audience_too_wide" });
    expect(await reasons("sales-extra")).not.toHaveProperty("canary-personal");
    const plazaReasons = Object.fromEntries(
      ((await ok(candidates(s.sam, plaza, "fin-company") as Promise<Res>)) as unknown as Json[]).map((c) => [
        c.name,
        c.canInstall,
      ]),
    );
    expect(plazaReasons).toEqual({ "fin-company": true });

    // The flagged version is refused on install too.
    await fails(install(s.sam, finanzas, finFlagged.skillId) as Promise<Res>, 409, "skill_outside_content");
    expect((await installRows(finanzas)).map((r) => r.skill_id)).toEqual([finCompany.skillId]);
  });
});

describe("changing and removing an install", () => {
  it("PATCH changes the channel (audited skill.pinned); DELETE removes it (audited skill.uninstalled); a required skill is not removable", async () => {
    const changed = await ok(
      patch(s.sam, finanzas, finCompany.skillId, {
        channel: "candidate",
        pinnedVersionId: null,
      }) as Promise<Res>,
    );
    expect((changed.installed as Json[])[0]).toMatchObject({ name: "fin-company", channel: "candidate" });
    const pinned = await ok(
      patch(s.sam, finanzas, finCompany.skillId, {
        channel: "stable",
        pinnedVersionId: finCompany.versionId,
      }) as Promise<Res>,
    );
    expect((pinned.installed as Json[])[0]).toMatchObject({
      channel: "stable",
      pinnedVersion: { seq: 1, version: "1.0.0" },
    });
    expect(
      (
        await q(
          "select metadata from app.audit_events where action = 'skill.pinned' and metadata->>'subjectId' = $1",
          [finanzas],
        )
      ).length,
    ).toBe(2);

    await fails(remove(s.sam, finanzas, canaries.company.skillId) as Promise<Res>, 409, "skill_mandatory");
    await fails(install(s.sam, finanzas, canaries.company.skillId) as Promise<Res>, 409, "skill_mandatory");

    const after = await ok(remove(s.sam, finanzas, finCompany.skillId) as Promise<Res>);
    expect(after.installed).toEqual([]);
    expect(await installRows(finanzas)).toEqual([]);
    const [audit] = await q(
      "select metadata from app.audit_events where action = 'skill.uninstalled' and metadata->>'subjectId' = $1",
      [finanzas],
    );
    expect(audit!.metadata).toEqual({ skillId: finCompany.skillId, subject: "agent", subjectId: finanzas });
    await fails(remove(s.sam, finanzas, finCompany.skillId) as Promise<Res>, 404, "skill_not_found");
    expect((await samTurnWith(finanzas)).turn.skills.map((x: Json) => x.name)).not.toContain("fin-company");
  });

  it(`the ${STORE_SKILL_LIMITS.installs + 1}st install answers skill_install_cap`, async () => {
    // Plaza (organization-wide) already holds the cap: company skills written directly.
    await s.su.query(
      `with made as (
         insert into app.skills (organization_id, owner_user_id, scope, name, title, description, state)
         select $1, $2, 'org', 'cap-' || lpad(g::text, 2, '0'), 'cap-' || lpad(g::text, 2, '0'), 'Cap filler.', 'active'
           from generate_series(1, $4::int) g
         returning id)
       insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       select $1, id, 'agent', $3, 'stable', false, $2 from made`,
      [s.orgA, s.samId, plaza, STORE_SKILL_LIMITS.installs],
    );
    await fails(install(s.sam, plaza, finCompany.skillId) as Promise<Res>, 409, "skill_install_cap");
    expect((await installRows(plaza)).length).toBe(STORE_SKILL_LIMITS.installs);
    const [c] = (await ok(candidates(s.sam, plaza, "fin-company") as Promise<Res>)) as unknown as Json[];
    expect(c).toMatchObject({ name: "fin-company", canInstall: false, reason: "install_cap" });
  });
});

describe("an absolute bound on a bot's install rows (07.45 CR-01 follow-up)", () => {
  /** `live` active and `archived` archived company skills, each installed on `agentId` (written directly). */
  const fill = (agentId: string, prefix: string, live: number, archived: number) =>
    s.su.query(
      `with made as (
         insert into app.skills (organization_id, owner_user_id, scope, name, title, description, state, archived_at)
         select $1, $2, 'org', $5 || lpad(g::text, 3, '0'), $5 || lpad(g::text, 3, '0'), 'Cap filler.',
                case when g > $4::int then 'archived' else 'active' end, case when g > $4::int then now() end
           from generate_series(1, $4::int + $6::int) g
         returning id)
       insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       select $1, id, 'agent', $3, 'stable', false, $2 from made`,
      [s.orgA, s.samId, agentId, live, prefix, archived],
    );

  it("at 50 live and 50 archived the view lists at most 50 installs (live first) and nothing more installs", async () => {
    const vault = await teamBot("Vault");
    await fill(
      vault,
      "vault-cap-",
      STORE_SKILL_LIMITS.installs,
      STORE_SKILL_LIMITS.installRows - STORE_SKILL_LIMITS.installs,
    );
    const res = BotSkillsView.parse(await ok(view(s.sam, vault) as Promise<Res>));
    expect(res.installed).toHaveLength(STORE_SKILL_LIMITS.installs);
    expect(res.installed.every((i) => !i.archived)).toBe(true);
    await fails(install(s.sam, vault, finCompany.skillId) as Promise<Res>, 409, "skill_install_cap");
  });

  it("at 40 live and 60 archived (100 rows) nothing more installs, and the candidates say install_cap", async () => {
    const keep = await teamBot("Keep");
    await fill(
      keep,
      "keep-cap-",
      STORE_SKILL_LIMITS.installs - 10,
      STORE_SKILL_LIMITS.installRows - STORE_SKILL_LIMITS.installs + 10,
    );
    BotSkillsView.parse(await ok(view(s.sam, keep) as Promise<Res>));
    await fails(install(s.sam, keep, finCompany.skillId) as Promise<Res>, 409, "skill_install_cap");
    expect((await installRows(keep)).length).toBe(STORE_SKILL_LIMITS.installRows);
    const [c] = (await ok(candidates(s.sam, keep, "fin-company") as Promise<Res>)) as unknown as Json[];
    expect(c).toMatchObject({ name: "fin-company", canInstall: false, reason: "install_cap" });
  });
});

describe("tenant isolation (D-37)", () => {
  it("Leo's organization gets 404 for every route on organization A's bot", async () => {
    const before = await installRows(finanzas);
    await fails(view(s.leo, finanzas) as Promise<Res>, 404, "agent_not_found");
    await fails(candidates(s.leo, finanzas, "canary") as Promise<Res>, 404, "agent_not_found");
    await fails(install(s.leo, finanzas, finCompany.skillId) as Promise<Res>, 404, "agent_not_found");
    await fails(
      patch(s.leo, finanzas, finCompany.skillId, {
        channel: "stable",
        pinnedVersionId: null,
      }) as Promise<Res>,
      404,
      "agent_not_found",
    );
    await fails(remove(s.leo, finanzas, canaries.company.skillId) as Promise<Res>, 404, "agent_not_found");
    expect(await installRows(finanzas)).toEqual(before);
  });
});
