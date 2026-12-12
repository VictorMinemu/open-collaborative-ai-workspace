import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CanarySkills,
  canaryTokenOf,
  type Json,
  type SkillsStack,
  seedCanarySkills,
  seedSkill,
  skillMd,
  startSkillsStack,
} from "../../testing-skills";
import { createPermissionService } from "../organization";
import {
  deleteSkillObject,
  effectiveSkillsForUser,
  getSkillObject,
  installSkillFor,
  isSkillMaintainer,
  listSkillVersionFiles,
  loadSkillVersionFiles,
  putSkillObject,
  readSkillVersionFile,
  recordSkillUse,
  skillAccess,
  skillObjectKey,
  skillsForAudience,
  skillUsage30d,
  uninstallSkillFor,
} from "./index";

/**
 * 07.27-06 (D-06, D-07, D-08, D-17, D-35, D-37; T-0727-06-I, -I2, -D): the skills helper layer, on real PostgreSQL,
 * Redis and Garage. Every helper runs in the caller's own tenant transaction and reads skills only through the 07.27-04
 * SQL functions and the RLS-guarded tables, so another organization, another member and an admin get nothing of a
 * person's personal skill.
 *
 * Personas (`startSkillsStack`): organization A: Sam (admin), Ana and Mia (members of Sales), Lia (lead of Sales);
 * organization B: Leo. Canary skills: `canary-personal` (Ana's, installed for Ana), `canary-team` (Sales, required for
 * Sales), `canary-company` (required for the company).
 *
 * Runs at the wave merge: it needs 07.27-04's tables and functions (same wave) and is red before it.
 */

let s: SkillsStack;
let canary: CanarySkills;

/** `fn` in a tenant transaction of organization A (or `org`) as `userId`. */
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>, org?: string) =>
  s.stack.built.core.db.withTenant({ organizationId: org ?? s.orgA, userId }, fn);

const core = () => s.stack.built.core;

/** The thrown error's HTTP status and code (an `HttpError`), or null when `p` resolved. */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => ({
      status: (e as { statusCode?: number }).statusCode,
      code: (e as { code?: string }).code,
    }),
  );

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the readable and effective sets (D-06, D-07, D-37)", () => {
  it("effectiveSkillsForUser returns Ana's mandatory and installed skills and Leo's call in another org returns none", async () => {
    const ana = await as(s.anaId, (tx) => effectiveSkillsForUser(tx, { userId: s.anaId }));
    const byName = new Map(ana.map((e) => [e.name, e]));
    expect([...byName.keys()].sort()).toEqual(["canary-company", "canary-personal", "canary-team"]);
    expect(byName.get("canary-personal")).toMatchObject({
      skillId: canary.personal.skillId,
      versionId: canary.personal.versionId,
      reason: "installed",
      mandatory: false,
      hiddenBy: null,
      title: "canary-personal",
      description: "Canary personal skill for audience tests.",
    });
    expect(byName.get("canary-team")).toMatchObject({
      skillId: canary.team.skillId,
      versionId: canary.team.versionId,
      reason: "mandatory_unit",
      mandatory: true,
      requiredUnitId: s.sales,
    });
    expect(byName.get("canary-company")).toMatchObject({
      skillId: canary.company.skillId,
      reason: "mandatory_org",
      mandatory: true,
    });

    // Mia (another member of Sales): the team and company skills only.
    const mia = await as(s.miaId, (tx) => effectiveSkillsForUser(tx, { userId: s.miaId }));
    expect(mia.map((e) => e.name).sort()).toEqual(["canary-company", "canary-team"]);

    // Leo, in organization B: nothing of organization A, for himself or for Ana's id.
    expect(await as(s.leoId, (tx) => effectiveSkillsForUser(tx, { userId: s.leoId }), s.orgB)).toEqual([]);
    expect(await as(s.leoId, (tx) => effectiveSkillsForUser(tx, { userId: s.anaId }), s.orgB)).toEqual([]);
  });

  it("an admin's transaction gets no personal skill of Ana's (the RLS backstop)", async () => {
    // Sam asks for Ana's effective set: the shared skills come back, Ana's personal skill never does.
    const seenBySam = await as(s.samId, (tx) => effectiveSkillsForUser(tx, { userId: s.anaId }));
    expect(seenBySam.map((e) => e.skillId)).not.toContain(canary.personal.skillId);
    expect(seenBySam.map((e) => e.name).sort()).toEqual(["canary-company", "canary-team"]);
    // A user-less (cell) transaction reads no personal skill either.
    const cell = await as(null, (tx) => effectiveSkillsForUser(tx, { userId: s.anaId }));
    expect(cell.map((e) => e.skillId)).not.toContain(canary.personal.skillId);
  });

  it("skillAccess: the owner reads her personal skill, another member and an admin do not", async () => {
    const access = (userId: string, skillId: string, org?: string) =>
      as(userId, (tx) => skillAccess(tx, { skillId, userId }), org);
    expect(await access(s.anaId, canary.personal.skillId)).toBe("owner");
    expect(await access(s.miaId, canary.personal.skillId)).toBeNull();
    expect(await access(s.samId, canary.personal.skillId)).toBeNull();
    expect(await access(s.leoId, canary.personal.skillId, s.orgB)).toBeNull();
    expect(await access(s.miaId, canary.team.skillId)).toBe("unit");
    expect(await access(s.leoId, canary.company.skillId, s.orgB)).toBeNull();
  });

  it("isSkillMaintainer: the owner, a lead of the scope unit and an admin of a company skill; never another member", async () => {
    const perms = createPermissionService(core());
    const maintainer = (userId: string, skillId: string) =>
      as(userId, (tx) => isSkillMaintainer(tx, perms, { skillId, userId }));
    expect(await maintainer(s.anaId, canary.personal.skillId)).toBe(true);
    expect(await maintainer(s.miaId, canary.personal.skillId)).toBe(false);
    expect(await maintainer(s.samId, canary.personal.skillId)).toBe(false);
    expect(await maintainer(s.liaId, canary.team.skillId)).toBe(true);
    expect(await maintainer(s.miaId, canary.team.skillId)).toBe(false);
    expect(await maintainer(s.samId, canary.company.skillId)).toBe(true);
    expect(await maintainer(s.miaId, canary.company.skillId)).toBe(false);
  });

  it("skillsForAudience keeps canary-company only for an unbounded audience", async () => {
    const all = [canary.personal.skillId, canary.team.skillId, canary.company.skillId];
    const audience = (userIds: string[], unbounded: boolean) =>
      as(s.anaId, (tx) => skillsForAudience(tx, { skillIds: all, userIds, unbounded }));
    expect([...(await audience([], true))]).toEqual([canary.company.skillId]);
    expect([...(await audience([s.anaId], false))].sort()).toEqual([...all].sort());
    expect([...(await audience([s.anaId, s.miaId], false))].sort()).toEqual(
      [canary.team.skillId, canary.company.skillId].sort(),
    );
    expect(
      await as(s.anaId, (tx) =>
        skillsForAudience(tx, { skillIds: [], userIds: [s.anaId], unbounded: false }),
      ),
    ).toEqual(new Set());
  });
});

describe("installs (D-08, D-17, D-35)", () => {
  it("installSkillFor refuses the 51st install skill_install_cap and audits skill.installed with ids only", async () => {
    // Lia installs 50 company skills (readable by every member, required for nobody); the 51st is refused.
    const skills = [];
    for (let i = 0; i < 51; i++) {
      skills.push(
        await seedSkill(s.su, { org: s.orgA, ownerUserId: s.samId, scope: "org", name: `cap-skill-${i}` }),
      );
    }
    for (const sk of skills.slice(0, 50)) {
      const row = await as(s.liaId, (tx) =>
        installSkillFor(tx, core(), {
          skillId: sk.skillId,
          subject: "user",
          subjectId: s.liaId,
          actorUserId: s.liaId,
        }),
      );
      expect(row).toMatchObject({
        skillId: sk.skillId,
        subject: "user",
        subjectId: s.liaId,
        channel: "stable",
      });
    }
    const last = skills[50];
    expect(
      await refusal(
        as(s.liaId, (tx) =>
          installSkillFor(tx, core(), {
            skillId: last?.skillId as string,
            subject: "user",
            subjectId: s.liaId,
            actorUserId: s.liaId,
          }),
        ),
      ),
    ).toEqual({ status: 409, code: "skill_install_cap" });
    const count = await s.su.query(
      "select count(*)::int as n from app.skill_installs where subject = 'user' and subject_id = $1",
      [s.liaId],
    );
    expect(count.rows[0]).toEqual({ n: 50 });

    const audits = (
      await s.su.query(
        "select actor_id, user_id, resource_id, metadata from app.audit_events where action = 'skill.installed' and user_id = $1",
        [s.liaId],
      )
    ).rows as Json[];
    expect(audits).toHaveLength(50);
    const allowed = new Set(["skillId", "subject", "subjectId", "channel", "versionId"]);
    for (const a of audits) {
      expect(a.actor_id).toBe(s.liaId);
      for (const key of Object.keys(a.metadata)) expect(allowed.has(key), key).toBe(true);
      // Ids, the closed subject and channel, never a name.
      expect(JSON.stringify(a.metadata)).not.toMatch(/cap-skill/u);
    }
  });

  it("installSkillFor refuses a skill the actor cannot read skill_not_found", async () => {
    expect(
      await refusal(
        as(s.miaId, (tx) =>
          installSkillFor(tx, core(), {
            skillId: canary.personal.skillId,
            subject: "user",
            subjectId: s.miaId,
            actorUserId: s.miaId,
          }),
        ),
      ),
    ).toEqual({ status: 404, code: "skill_not_found" });
    expect(
      await refusal(
        as(
          s.leoId,
          (tx) =>
            installSkillFor(tx, core(), {
              skillId: canary.company.skillId,
              subject: "user",
              subjectId: s.leoId,
              actorUserId: s.leoId,
            }),
          s.orgB,
        ),
      ),
    ).toEqual({ status: 404, code: "skill_not_found" });
  });

  it("uninstallSkillFor refuses a mandatory install skill_mandatory", async () => {
    for (const skill of [canary.team, canary.company]) {
      expect(
        await refusal(
          as(s.anaId, (tx) =>
            uninstallSkillFor(tx, core(), {
              skillId: skill.skillId,
              subject: "user",
              subjectId: s.anaId,
              actorUserId: s.anaId,
            }),
          ),
        ),
      ).toEqual({ status: 409, code: "skill_mandatory" });
    }

    // Her own install uninstalls, audited with ids only.
    await as(s.anaId, (tx) =>
      uninstallSkillFor(tx, core(), {
        skillId: canary.personal.skillId,
        subject: "user",
        subjectId: s.anaId,
        actorUserId: s.anaId,
      }),
    );
    const left = await s.su.query("select count(*)::int as n from app.skill_installs where skill_id = $1", [
      canary.personal.skillId,
    ]);
    expect(left.rows[0]).toEqual({ n: 0 });
    const audit = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'skill.uninstalled' and resource_id = $1",
        [canary.personal.skillId],
      )
    ).rows as Json[];
    expect(audit).toEqual([
      { metadata: { skillId: canary.personal.skillId, subject: "user", subjectId: s.anaId } },
    ]);
    // A second uninstall finds nothing to remove.
    expect(
      await refusal(
        as(s.anaId, (tx) =>
          uninstallSkillFor(tx, core(), {
            skillId: canary.personal.skillId,
            subject: "user",
            subjectId: s.anaId,
            actorUserId: s.anaId,
          }),
        ),
      ),
    ).toEqual({ status: 404, code: "skill_not_found" });
    // Reinstalled for the cases below.
    await as(s.anaId, (tx) =>
      installSkillFor(tx, core(), {
        skillId: canary.personal.skillId,
        subject: "user",
        subjectId: s.anaId,
        actorUserId: s.anaId,
      }),
    );
  });
});

describe("files, uses and objects (D-17, D-35, D-37)", () => {
  it("readSkillVersionFile pages at 64 KiB", async () => {
    const ascii = "abcdefghij".repeat(20_480); // 204,800 bytes
    // One ASCII byte, then two-byte characters: every page boundary at an even offset falls inside a character.
    const accented = `a${"é".repeat(70_000)}`;
    const big = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "big-files",
      files: [
        { path: "SKILL.md", text: skillMd({ name: "big-files", description: "Paging.", body: "# Big\n" }) },
        { path: "docs/ascii.md", text: ascii },
        { path: "docs/accented.md", text: accented },
      ],
    });
    const storage = s.stack.built.storage;
    const read = (path: string, offset?: number, who = s.anaId) =>
      as(who, (tx) =>
        readSkillVersionFile(tx, storage, {
          versionId: big.versionId,
          path,
          ...(offset === undefined ? {} : { offset }),
        }),
      );

    const pages = [];
    for (const offset of [0, 65_536, 131_072, 196_608]) pages.push(await read("docs/ascii.md", offset));
    expect(pages.map((p) => (p?.kind === "text" ? p.nextOffset : "binary"))).toEqual([
      65_536,
      131_072,
      196_608,
      undefined,
    ]);
    expect(pages.map((p) => (p?.kind === "text" ? p.text : "")).join("")).toBe(ascii);
    expect(pages[0]).toMatchObject({ kind: "text", bytes: 204_800 });

    // The accented file: each page ends on a character boundary and the pages join back to the file.
    let offset: number | undefined = 0;
    const texts: string[] = [];
    while (offset !== undefined) {
      const page = await read("docs/accented.md", offset);
      if (page?.kind !== "text") throw new Error("expected a text page");
      expect(Buffer.byteLength(page.text, "utf8")).toBeLessThanOrEqual(65_536);
      expect(page.text).not.toContain("�");
      texts.push(page.text);
      offset = page.nextOffset;
    }
    expect(texts.length).toBeGreaterThan(2);
    expect(texts.join("")).toBe(accented);

    // A path the version does not hold, and another member's read of Ana's personal file, answer null.
    expect(await read("docs/missing.md")).toBeNull();
    expect(await read("docs/ascii.md", 0, s.miaId)).toBeNull();
    expect(await read("docs/ascii.md", 0, s.samId)).toBeNull();

    // The listing and the full load of the version (sorted by path).
    const listed = await as(s.anaId, (tx) => listSkillVersionFiles(tx, big.versionId));
    expect(listed.map((f) => f.path)).toEqual(["SKILL.md", "docs/accented.md", "docs/ascii.md"]);
    expect(listed[2]).toMatchObject({ kind: "text", bytes: 204_800 });
    expect(await as(s.miaId, (tx) => listSkillVersionFiles(tx, big.versionId))).toEqual([]);
    const loaded = await as(s.anaId, (tx) => loadSkillVersionFiles(tx, storage, big.versionId));
    expect(Buffer.from(loaded.find((f) => f.path === "docs/ascii.md")?.content ?? []).toString("utf8")).toBe(
      ascii,
    );
  });

  it("recordSkillUse writes ids only", async () => {
    const conversationId = randomUUID();
    await as(s.anaId, (tx) =>
      recordSkillUse(tx, {
        skillId: canary.company.skillId,
        versionId: canary.company.versionId,
        surface: "ai_chat",
        userId: s.anaId,
        agentId: null,
        conversationId,
        workSessionId: null,
      }),
    );
    const row = (
      await s.su.query("select * from app.skill_uses where skill_id = $1", [canary.company.skillId])
    ).rows[0] as Json;
    expect(row).toMatchObject({
      organization_id: s.orgA,
      skill_id: canary.company.skillId,
      version_id: canary.company.versionId,
      surface: "ai_chat",
      user_id: s.anaId,
      agent_id: null,
      conversation_id: conversationId,
      work_session_id: null,
    });
    // No column of the table can hold text: ids, the closed surface and the time only.
    const columns = (
      await s.su.query(
        `select column_name, data_type from information_schema.columns
          where table_schema = 'app' and table_name = 'skill_uses' order by column_name`,
      )
    ).rows as Json[];
    const free = columns.filter((c) => !["uuid", "timestamp with time zone"].includes(c.data_type));
    expect(free.map((c) => c.column_name)).toEqual(["surface"]);
    expect(await as(s.anaId, (tx) => skillUsage30d(tx, canary.company.skillId))).toEqual({
      total: 1,
      bySurface: { bot: 0, work_zone: 0, ai_chat: 1 },
    });
  });

  it("putSkillObject keys are ids and a sha256 only", async () => {
    const storage = s.stack.built.storage;
    if (!storage) throw new Error("the stack has no object storage");
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = skillObjectKey(s.orgA, canary.personal.skillId, sha);
    expect(key).toBe(`org/${s.orgA}/skills/${canary.personal.skillId}/${sha}`);
    // Only ids and a hash make a key.
    expect(() => skillObjectKey(s.orgA, "../etc", sha)).toThrow();
    expect(() => skillObjectKey(s.orgA, canary.personal.skillId, "logo.png")).toThrow();

    await putSkillObject(storage, key, bytes);
    expect(Buffer.from((await getSkillObject(storage, key)) ?? [])).toEqual(Buffer.from(bytes));
    // The key names the content: other bytes under it are refused.
    await expect(putSkillObject(storage, key, new Uint8Array([9, 9]))).rejects.toThrow();
    await deleteSkillObject(storage, [key]);
    expect(await getSkillObject(storage, key)).toBeNull();
  });

  it("the canary tokens are fixed per name", () => {
    expect(canaryTokenOf("canary-personal")).toMatch(/^CANARY-PERSONAL-[0-9a-f]{16}$/u);
    expect(canaryTokenOf("canary-personal")).toBe(canaryTokenOf("canary-personal"));
    expect(canaryTokenOf("canary-team")).not.toBe(canaryTokenOf("canary-company"));
  });
});
