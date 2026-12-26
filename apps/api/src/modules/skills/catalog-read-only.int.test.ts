import { createHash, randomUUID } from "node:crypto";
import { prepareSkillVersion } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpError } from "../../lib/errors";
import {
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedSkill,
  skillMd,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { createPermissionService } from "../organization";
import { KNOWN_OCW_TOOLS, type SkillDraftRow, saveDraftAsVersion } from "./drafts";
import { growthVersionPair } from "./growth-manifests";
import { stageGrowthPublication } from "./growth-review";
import type { SkillsCtx } from "./index";
import { createSkillVersion } from "./store";

/**
 * Phase 07.45-05 (D-09, D-14; SKP-05): a built-in catalog skill is read-only in content. Every write path refuses it with
 * 409 `skill_catalog_read_only` and changes nothing (its versions, files, working copies, shares, reviews and row stay
 * as they were), even for Sam, an admin and therefore one of its maintainers in SQL. The lifecycle and install acts
 * keep working on the same skill: Ana installs, pins and uninstalls it; Sam requires it for the company, stops requiring
 * it, archives and restores it.
 *
 * HTTP routes are driven as the person who would normally be allowed. The job- and turn-applied paths (Save of an
 * update draft, a memory-growth update, the central version insert) call the function the job or apply calls. The bot's
 * `ocw_skill_draft` update of a catalog skill lives in `agent-channel/skill-draft.int.test.ts` (it needs the sandbox
 * stack's cell and turns).
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana (member of Sales).
 */

let s: SkillsStack;
let ctx: SkillsCtx;
let catalogId: string;
let catalogVersionId: string;

const CODE = "skill_catalog_read_only";

const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
  s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, fn);

/** What a refused write must leave untouched: every row a content write could add, change or remove. */
async function snapshot(skillId: string): Promise<Json> {
  const one = async (text: string) => (await s.su.query(text, [skillId])).rows[0] as Json;
  return {
    skill: await one(
      `select state, title, description, stable_version_id, candidate_version_id, owner_user_id, scope,
              catalog_key, catalog_sha256, outside_content, updated_at
         from app.skills where id = $1`,
    ),
    versions: await one(
      `select count(*)::int as n, coalesce(max(seq), 0)::int as top,
              bool_or(outside_content) as flagged, max(reviewed_at) as reviewed
         from app.skill_versions where skill_id = $1`,
    ),
    files: await one(
      `select count(*)::int as n from app.skill_files f join app.skill_versions v on v.id = f.version_id
        where v.skill_id = $1`,
    ),
    copies: await one("select count(*)::int as n from app.skill_working_copies where skill_id = $1"),
    shares: await one("select count(*)::int as n from app.skill_shares where skill_id = $1"),
    reviews: await one(
      "select count(*)::int as n, count(*) filter (where status <> 'pending')::int as decided from app.skill_reviews where skill_id = $1",
    ),
  };
}

/** A version input the store would accept (one SKILL.md under the catalog skill's own name). */
async function versionInput(name: string) {
  const prepared = await prepareSkillVersion(
    [
      {
        path: "SKILL.md",
        kind: "text",
        text: skillMd({ name, description: "Changed by a person.", body: "# Changed\n\nNew text.\n" }),
      },
    ],
    { knownOcwTools: KNOWN_OCW_TOOLS },
  );
  if (!prepared.ok) throw new Error("test version did not prepare");
  return prepared;
}

/** Runs `fn` and answers the HttpError it threw (or fails the test when it threw nothing or something else). */
async function refusalOf(fn: () => Promise<unknown>): Promise<HttpError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error("expected a refusal, the write succeeded");
}

beforeAll(async () => {
  s = await startSkillsStack();
  const { core } = s.stack.built;
  ctx = {
    core,
    perms: createPermissionService(core),
    approvals: s.stack.built.approvals,
    storage: s.stack.built.storage,
  } as SkillsCtx;
  await syncCatalogFor(s, s.orgA);
  const row = await s.su.query(
    "select id, stable_version_id from app.skills where organization_id = $1 and catalog_key = 'meeting-notes'",
    [s.orgA],
  );
  catalogId = row.rows[0].id as string;
  catalogVersionId = row.rows[0].stable_version_id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

type Who = "sam" | "ana";
interface HttpRow {
  write: string;
  who: Who;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: () => string;
  body?: () => Json;
}

/** Every HTTP content write on a catalog skill (D-14), as the person who would normally be allowed. */
const HTTP_REFUSED: HttpRow[] = [
  {
    write: "open a working copy (maintainer)",
    who: "sam",
    method: "GET",
    path: () => `/skills/${catalogId}/working`,
  },
  {
    write: "open a working copy (member)",
    who: "ana",
    method: "GET",
    path: () => `/skills/${catalogId}/working`,
  },
  {
    write: "save a working file",
    who: "sam",
    method: "PUT",
    path: () => `/skills/${catalogId}/working/files/references/notes.md`,
    body: () => ({ text: "# Notes\n", baseSha: null }),
  },
  {
    write: "delete a working file",
    who: "sam",
    method: "DELETE",
    path: () => `/skills/${catalogId}/working/files/references/notes.md`,
  },
  {
    write: "start a working upload",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/working/upload`,
    body: () => ({ path: "assets/logo.png", bytes: 10, contentType: "image/png", sha256: "a".repeat(64) }),
  },
  {
    write: "rename a working file",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/working/rename`,
    body: () => ({ from: "references/a.md", to: "references/b.md" }),
  },
  {
    write: "load a draft into the working copy",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/working/load-draft`,
    body: () => ({ draftId: randomUUID() }),
  },
  {
    write: "save a version from the working copy",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/working/save`,
    body: () => ({ bump: "patch", changelog: "Tighter wording" }),
  },
  {
    write: "discard the working copy",
    who: "sam",
    method: "DELETE",
    path: () => `/skills/${catalogId}/working`,
  },
  {
    write: "share",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/grants`,
    body: () => ({ grants: [{ kind: "user", id: s.anaId, level: "edit" }] }),
  },
  {
    write: "change a share's level",
    who: "sam",
    method: "PATCH",
    path: () => `/skills/${catalogId}/grants/${randomUUID()}`,
    body: () => ({ level: "edit" }),
  },
  {
    write: "unshare",
    who: "sam",
    method: "DELETE",
    path: () => `/skills/${catalogId}/grants/${randomUUID()}`,
  },
  {
    write: "request publish",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/publish`,
    body: () => ({ target: { kind: "org" }, seq: 1 }),
  },
  {
    write: "request promote",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/promote`,
    body: () => ({ seq: 1 }),
  },
  {
    write: "mark a version reviewed",
    who: "sam",
    method: "POST",
    path: () => `/skills/${catalogId}/versions/1/reviewed`,
  },
  { write: "delete", who: "sam", method: "DELETE", path: () => `/skills/${catalogId}` },
  {
    write: "update from an import source",
    who: "sam",
    method: "POST",
    path: () => "/skill-imports",
    body: () => ({ source: "zip", filename: "meeting-notes.zip", bytes: 1000, updateSkillId: catalogId }),
  },
];

describe("every content write on a catalog skill is refused 409 skill_catalog_read_only (07.45-05)", () => {
  for (const row of HTTP_REFUSED) {
    it(`${row.write} (${row.who})`, async () => {
      const before = await snapshot(catalogId);
      const client = s[row.who];
      await fails(
        client.request(row.method, `/api/v1${row.path()}`, row.body?.()) as Promise<Res>,
        409,
        CODE,
      );
      expect(await snapshot(catalogId)).toEqual(before);
    });
  }

  it("the central version insert refuses a catalog target (any future path)", async () => {
    const before = await snapshot(catalogId);
    const prepared = await versionInput("meeting-notes");
    const err = await refusalOf(() =>
      asUser(s.samId, (tx) =>
        createSkillVersion(tx, ctx, {
          skillId: catalogId,
          files: prepared.files,
          frontmatter: prepared.frontmatter,
          manifestSha256: prepared.manifestSha256,
          findings: prepared.findings,
          semver: "1.0.1",
          changelog: "Changed by a person",
          origin: "editor",
          authorUserId: s.samId,
          authorAgentId: null,
          outsideContent: false,
        }),
      ),
    );
    expect([err.statusCode, err.code]).toEqual([409, CODE]);
    expect(await snapshot(catalogId)).toEqual(before);
  });

  it("saving an agent's update draft of it is refused with the code (the skill.save apply)", async () => {
    const before = await snapshot(catalogId);
    const now = new Date();
    const draft: SkillDraftRow = {
      id: randomUUID(),
      organizationId: s.orgA,
      growthSuggestionId: null,
      ownerUserId: s.anaId,
      agentId: randomUUID(),
      conversationId: randomUUID(),
      messageId: null,
      eventId: null,
      skillId: catalogId,
      baseVersionId: catalogVersionId,
      payload: {
        name: "meeting-notes",
        title: "Meeting notes",
        description: "Changed by an agent.",
        body: "# Meeting notes\n\nChanged.\n",
        files: [],
        changelog: "Changed by an agent",
      },
      draftSha256: "b".repeat(64),
      findings: [],
      tainted: false,
      state: "pending",
      savedVersionId: null,
      approvalRequestId: null,
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      createdAt: now.toISOString(),
      decidedAt: null,
    } as SkillDraftRow;
    for (const decider of [s.anaId, s.samId]) {
      const saved = await asUser(decider, (tx) =>
        saveDraftAsVersion(tx, ctx, { draft: { ...draft, ownerUserId: decider }, deciderUserId: decider }),
      );
      expect(saved).toEqual({ ok: false, code: CODE });
    }
    expect(await snapshot(catalogId)).toEqual(before);
  });

  it("a memory-growth update of it is refused before any version is staged", async () => {
    const before = await snapshot(catalogId);
    const err = await refusalOf(() =>
      asUser(s.samId, async (tx) => {
        const pair = await growthVersionPair(tx, ctx, {
          skillId: catalogId,
          baseVersionId: catalogVersionId,
          body: "# Meeting notes\n\nA growth review rewrote this body.\n",
        });
        if (!pair) throw new Error("the growth pair did not prepare");
        return stageGrowthPublication(tx, ctx, {
          pair,
          suggestionId: randomUUID(),
          agentId: randomUUID(),
          changelog: "Learned from use",
        });
      }),
    );
    expect([err.statusCode, err.code]).toEqual([409, CODE]);
    expect(await snapshot(catalogId)).toEqual(before);
  });
});

describe("a review pending on a skill that is a catalog row cannot be decided (07.45-05)", () => {
  it("Sam's decision on the review is refused and the review stays pending", async () => {
    // An ordinary company skill with a candidate under review, then turned into a catalog row (what no shipped path
    // does; the decision guard is the backstop for a review that exists anyway).
    const seeded = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "ro-review",
    });
    const md = skillMd({
      name: "ro-review",
      description: "Seeded skill ro-review.",
      body: "# ro-review v2\n",
    });
    const v1 = skillMd({ name: "ro-review", description: "Seeded skill ro-review.", body: "# ro-review\n" });
    await ok(
      s.sam.request("PUT", `/api/v1/skills/${seeded.skillId}/working/files/SKILL.md`, {
        text: md,
        baseSha: createHash("sha256").update(v1).digest("hex"),
      }) as Promise<Res>,
    );
    await ok(
      s.sam.request("POST", `/api/v1/skills/${seeded.skillId}/working/save`, {
        bump: "patch",
        changelog: "Second version",
      }) as Promise<Res>,
      201,
    );
    const started = await ok(
      s.sam.request("POST", `/api/v1/skills/${seeded.skillId}/promote`, { seq: 2 }) as Promise<Res>,
    );
    const review = await s.su.query("select manifest_sha256 from app.skill_reviews where id = $1", [
      started.reviewId,
    ]);
    await s.su.query(
      `update app.skills set owner_user_id = null, catalog_key = 'ro-review', catalog_sha256 = $2 where id = $1`,
      [seeded.skillId, "c".repeat(64)],
    );
    const before = await snapshot(seeded.skillId);
    await fails(
      s.sam.request("POST", `/api/v1/skill-reviews/${started.reviewId}/decision`, {
        outcome: "approve",
        manifestSha: review.rows[0].manifest_sha256,
      }) as Promise<Res>,
      409,
      CODE,
    );
    expect(await snapshot(seeded.skillId)).toEqual(before);
    expect(before.reviews).toEqual({ n: 1, decided: 0 });
  });
});

describe("the lifecycle and install acts keep working on a catalog skill (07.45-05)", () => {
  const passes = async (res: Promise<Res> | Res) => {
    const r = await res;
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body as Json;
  };

  it("Ana installs it", async () => {
    await passes(s.ana.request("POST", `/api/v1/skills/${catalogId}/install`, {}) as Promise<Res>);
  });

  it("Ana pins it to version 1 and follows stable again", async () => {
    await passes(
      s.ana.request("PATCH", `/api/v1/skills/${catalogId}/install`, {
        channel: "stable",
        pinnedVersionId: catalogVersionId,
      }) as Promise<Res>,
    );
    await passes(
      s.ana.request("PATCH", `/api/v1/skills/${catalogId}/install`, {
        channel: "stable",
        pinnedVersionId: null,
      }) as Promise<Res>,
    );
  });

  it("Ana uninstalls it", async () => {
    await passes(s.ana.request("DELETE", `/api/v1/skills/${catalogId}/install`) as Promise<Res>);
  });

  let ruleId: string;
  it("Sam requires it for the company", async () => {
    const rule = await passes(
      s.sam.request("POST", `/api/v1/skills/${catalogId}/rules`, {
        target: { kind: "org" },
        version: "stable",
      }) as Promise<Res>,
    );
    ruleId = rule.id as string;
    expect(ruleId).toBeTruthy();
  });

  it("Sam stops requiring it", async () => {
    await passes(s.sam.request("DELETE", `/api/v1/skills/${catalogId}/rules/${ruleId}`) as Promise<Res>);
  });

  it("Sam archives it", async () => {
    await passes(s.sam.request("POST", `/api/v1/skills/${catalogId}/archive`) as Promise<Res>);
  });

  it("Sam restores it", async () => {
    await passes(s.sam.request("POST", `/api/v1/skills/${catalogId}/restore`) as Promise<Res>);
    const row = await s.su.query("select state from app.skills where id = $1", [catalogId]);
    expect(row.rows[0].state).toBe("active");
  });
});
