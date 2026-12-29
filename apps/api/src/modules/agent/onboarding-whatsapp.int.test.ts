import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { systemSkills } from "../skills";

/**
 * Phase 34 plan 19 (D-05, PWA-10; T-34-19-02): the interview offers WhatsApp as step 8, after the voices step, only
 * when the organization switch is on and the resolver allows `messaging.personal` for the owner. Otherwise the
 * interview turn's skill text is exactly the shipped SKILL.md and names WhatsApp nowhere. Real PostgreSQL and Redis,
 * through the owner's real turns.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owns Nova).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;

const SKILL_DIR = new URL("../skills/system/onboarding/", import.meta.url);
const skillMd = () => readFile(new URL("SKILL.md", SKILL_DIR), "utf8");
const stepMd = () => readFile(new URL("whatsapp-step.md", SKILL_DIR), "utf8");

async function switchTo(on: boolean) {
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, $2)
     on conflict (organization_id) do update set personal_whatsapp = excluded.personal_whatsapp`,
    [s.orgA, on],
  );
}

/** The skill block of Ana's next interview turn in her DM with Nova. */
async function interviewSkill(): Promise<{ name: string; version: string; text: string }> {
  const t = await s.turnOf(s.sam, novaDm, novaId);
  const skill = (t.turn as Json).onboarding?.skill as Json | undefined;
  if (!skill) throw new Error("the interview turn carries no skill");
  return { name: String(skill.name), version: String(skill.version), text: String(skill.text) };
}

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterEach(async () => {
  await s.su.query("delete from app.messaging_org_settings where organization_id = $1", [s.orgA]);
});

afterAll(async () => {
  await s?.stop();
});

describe("onboarding step 8: WhatsApp only when the switch and the grain allow it (D-05)", () => {
  it("with the switch off, the interview text is exactly SKILL.md and names WhatsApp nowhere", async () => {
    const skill = await interviewSkill();
    expect(skill.name).toBe("onboarding");
    expect(skill.text).toBe(await skillMd());
    expect(skill.text.toLowerCase()).not.toContain("whatsapp");
    expect(skill.version).toBe((await systemSkills()).internal("onboarding")?.version);
  });

  it("with the switch on but messaging.personal denied on the owner's unit (the Bots switch's grain), the same", async () => {
    await switchTo(true);
    const unit = randomUUID();
    await s.su.query(
      "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Sales', ARRAY[$1]::uuid[])",
      [unit, s.orgA],
    );
    await s.su.query(
      "insert into app.unit_memberships (organization_id, unit_id, user_id) values ($1, $2, $3)",
      [s.orgA, unit, s.samId],
    );
    const rule = (
      await s.su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, $2, 'everyone', null, 'messaging.personal', 'deny') returning id`,
        [s.orgA, unit],
      )
    ).rows[0].id as string;
    try {
      const skill = await interviewSkill();
      expect(skill.text).toBe(await skillMd());
      expect(skill.text.toLowerCase()).not.toContain("whatsapp");
    } finally {
      await s.su.query("delete from app.permission_rules where id = $1", [rule]);
      await s.su.query("delete from app.unit_memberships where unit_id = $1", [unit]);
      await s.su.query("delete from app.org_units where id = $1", [unit]);
    }
  });

  it("with the switch on and the grain allowed, step 8 follows step 7 and Last questions becomes step 9", async () => {
    await switchTo(true);
    const skill = await interviewSkill();
    const base = await skillMd();
    const step = await stepMd();
    const last = "\n8. **Last questions**";
    expect(base.split(last)).toHaveLength(2);
    expect(skill.text).toBe(base.replace(last, `\n${step}9. **Last questions**`));
    // Right after step 7's paragraph, and nothing else moved.
    const voice = skill.text.indexOf("7. **Voice per channel and audience**");
    const at = skill.text.indexOf("8. **WhatsApp**");
    expect(voice).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(voice);
    expect(skill.text.slice(voice, at)).not.toMatch(/\n\d+\. \*\*/);
    expect(skill.text).not.toContain("8. **Last questions**");
    expect(skill.text.split("9. **Last questions**")).toHaveLength(2);
    // The version is the skill's own (the content hash over every file of the folder).
    expect(skill.version).toBe((await systemSkills()).internal("onboarding")?.version);
  });

  it("an owner who already linked WhatsApp still gets step 8 (the step skips the linking)", async () => {
    await switchTo(true);
    const link = (
      await s.su.query(
        `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,
          retention_by,retention_revision,retention_at,risk_by,risk_at,status)
         values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected') returning id`,
        [s.orgA, s.samId],
      )
    ).rows[0].id as string;
    await s.su.query(
      "insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,retention_days) values ($1,$2,$3,'chosen',14)",
      [s.orgA, link, s.samId],
    );
    try {
      const skill = await interviewSkill();
      expect(skill.text).toContain(await stepMd());
      expect(skill.text).toContain("already linked");
    } finally {
      await s.su.query("delete from app.messaging_personal where link_id = $1", [link]);
      await s.su.query("delete from app.messaging_links where id = $1", [link]);
    }
  });
});
