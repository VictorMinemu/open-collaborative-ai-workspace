import { randomUUID } from "node:crypto";
import { BotSkillCandidate, SkillDetailView, SkillVersionView } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Json,
  ok,
  type Res,
  type SeededSkill,
  type SkillsStack,
  seedSkill,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";

/**
 * Phase 07.45-04 (D-07, D-20; SKP-04): a catalog skill is published by OCW, never by a person. Its page, its versions,
 * the viewer's list rows and a team bot's install candidates answer `owner: null` / `author.user: null` and scope kind
 * `ocw`; its page lists the packs it belongs to and offers no Share, Publish or Delete (Install, Required and Archive
 * follow today's rules). Every ordinary skill keeps its owner, author and acts on the same routes.
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana (member of Sales); one company skill and one personal skill of Ana's as the
 * regression controls; one company-wide team bot (Plaza).
 */

let s: SkillsStack;
let meetingId: string;
let companySkill: SeededSkill;
let personalSkill: SeededSkill;
let plaza: string;

beforeAll(async () => {
  s = await startSkillsStack();
  await syncCatalogFor(s, s.orgA);
  const row = await s.su.query(
    "select id from app.skills where organization_id = $1 and catalog_key = 'meeting-notes'",
    [s.orgA],
  );
  meetingId = row.rows[0].id as string;
  companySkill = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "org",
    name: "views-company",
  });
  personalSkill = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "views-personal",
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  plaza = (
    await ok(
      s.sam.request("POST", "/api/v1/agents", {
        name: "Plaza",
        username: `plaza${randomUUID().slice(0, 6)}`,
        instructions: "You are Plaza.",
        modelProvider: "mock",
        modelId: "mock-1",
      }) as Promise<Res>,
    )
  ).id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

const detail = async (who: SkillsStack["ana"], id: string) =>
  SkillDetailView.parse(await ok(who.request("GET", `/api/v1/skills/${id}`) as Promise<Res>));

describe("a catalog skill is published by Tandem (07.45-04)", () => {
  it("Ana's page of meeting-notes: no owner, the Tandem scope, its packs and no write acts", async () => {
    const d = await detail(s.ana, meetingId);
    expect(d.owner).toBeNull();
    expect(d.scope).toEqual({ kind: "ocw" });
    expect(d.catalog).toEqual({
      packs: [
        { id: "everyday-work", title: "Everyday work" },
        { id: "executive-assistant-office", title: "Executive assistant & office" },
      ],
    });
    expect(d.acts).toMatchObject({
      share: false,
      publish: false,
      delete: false,
      archive: false,
      enforce: false,
    });
    expect(d.published).toBeUndefined();
  });

  it("Sam (admin) may archive and require it, never share, publish or delete it", async () => {
    const d = await detail(s.sam, meetingId);
    expect(d.owner).toBeNull();
    expect(d.acts).toMatchObject({
      share: false,
      publish: false,
      delete: false,
      archive: true,
      enforce: true,
    });
    expect(d.tabs).toContain("access");
  });

  it("its versions list seq 1 from the catalog, authored by nobody", async () => {
    const versions = (await ok(
      s.ana.request("GET", `/api/v1/skills/${meetingId}/versions`) as Promise<Res>,
    )) as unknown as Json[];
    const parsed = versions.map((v) => SkillVersionView.parse(v));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ seq: 1, origin: "catalog", author: { user: null, agent: null } });
  });

  it("after Ana installs it, her Mine row names no owner and shows the Tandem scope", async () => {
    await ok(s.ana.request("POST", `/api/v1/skills/${meetingId}/install`, {}) as Promise<Res>);
    const mine = await ok(s.ana.request("GET", "/api/v1/skills?tab=mine") as Promise<Res>);
    const rows = (mine.groups as Json[]).flatMap((g) => g.rows as Json[]);
    const row = rows.find((r) => r.id === meetingId);
    expect(row).toBeDefined();
    expect(row?.owner).toBeNull();
    expect(row?.scope).toEqual({ kind: "ocw" });
  });

  it("a team bot's install candidates offer it with no owner", async () => {
    const list = (await ok(
      s.sam.request("GET", `/api/v1/agents/${plaza}/skills/candidates?q=meeting-notes`) as Promise<Res>,
    )) as unknown as Json[];
    const c = list.map((x) => BotSkillCandidate.parse(x)).find((x) => x.skillId === meetingId);
    expect(c).toBeDefined();
    expect(c?.owner).toBeNull();
    expect(c?.scope).toEqual({ kind: "ocw" });
  });
});

describe("ordinary skills keep their owner and author (regression)", () => {
  it("a company skill: owner Sam, company scope, no packs, the maintainer's acts", async () => {
    const d = await detail(s.sam, companySkill.skillId);
    expect(d.owner?.id).toBe(s.samId);
    expect(d.scope).toEqual({ kind: "company" });
    expect(d.catalog).toBeUndefined();
    expect(d.acts).toMatchObject({
      share: false,
      publish: false,
      delete: false,
      archive: true,
      enforce: true,
    });
    const versions = (await ok(
      s.sam.request("GET", `/api/v1/skills/${companySkill.skillId}/versions`) as Promise<Res>,
    )) as unknown as Json[];
    expect(versions[0]?.author?.user?.id).toBe(s.samId);
    expect(versions[0]?.origin).toBe("editor");
  });

  it("a personal skill: owner Ana, personal scope, share, publish and delete for her", async () => {
    const d = await detail(s.ana, personalSkill.skillId);
    expect(d.owner?.id).toBe(s.anaId);
    expect(d.scope).toEqual({ kind: "personal" });
    expect(d.catalog).toBeUndefined();
    expect(d.acts).toMatchObject({ share: true, publish: true, delete: true });
    const versions = (await ok(
      s.ana.request("GET", `/api/v1/skills/${personalSkill.skillId}/versions`) as Promise<Res>,
    )) as unknown as Json[];
    expect(versions[0]?.author?.user?.id).toBe(s.anaId);
    const mine = await ok(s.ana.request("GET", "/api/v1/skills?tab=mine") as Promise<Res>);
    const row = (mine.groups as Json[])
      .flatMap((g) => g.rows as Json[])
      .find((r) => r.id === personalSkill.skillId);
    expect(row?.owner?.id).toBe(s.anaId);
  });

  it("a team bot's candidates keep the company skill's owner", async () => {
    const list = (await ok(
      s.sam.request("GET", `/api/v1/agents/${plaza}/skills/candidates?q=views-company`) as Promise<Res>,
    )) as unknown as Json[];
    const c = list.find((x) => x.skillId === companySkill.skillId);
    expect(c?.owner?.id).toBe(s.samId);
    expect(c?.scope).toEqual({ kind: "company" });
  });
});
