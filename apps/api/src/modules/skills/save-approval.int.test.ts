import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { prepareSkillDraft } from "./drafts";

/**
 * 07.27-10 Task 2 (SKL-01, SKL-02; D-04, D-08, D-12, D-14, D-33, D-35): Save on the `skill_draft` card. Ana's Save
 * (`POST /cards/:messageId/decision { outcome: approved }`) creates her personal skill v1 (seq 1, 1.0.0, origin agent,
 * author Ana with Nova beside her, stable at once) and installs it for her, in one transaction, once, bound to the exact
 * stored draft. A second Save, a changed draft, another person deciding and every store refusal (the 101st skill, a name
 * she already uses, an expired draft) write no skill. Real PostgreSQL, Redis and pg-boss; drafts staged through the
 * real cell route.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owner of the personal agent Nova, set `ready`), Mia =
 * `s.alex` (standard member), Sam = `s.victor` (admin), Leo = `s.eve` (organization B). Scout is organization A's team
 * bot.
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;

const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const DESCRIPTION = "How we write to suppliers: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief. Name the order number.\n";

async function novaTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  // This file stages more drafts for Ana than her daily allowance (07.27-25, ten a day): earlier ones leave the window.
  await s.su.query(
    "update app.skill_drafts set created_at = now() - interval '25 hours' where owner_user_id = $1",
    [s.samId],
  );
  return s.turnOf(s.sam, chatId, novaId, { body: `a skill please ${randomUUID().slice(0, 6)}` });
}

/** Nova drafts `name` for Ana through the real cell route; answers the draft and card ids. */
async function stage(
  name: string,
  extra: Json = {},
  ev?: Json,
): Promise<{ draftId: string; messageId: string }> {
  const turn = ev ?? (await novaTurn());
  const res = await s.cell("/skills/draft", {
    eventId: turn.eventId,
    name,
    description: DESCRIPTION,
    body: BODY,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  return res.body as { draftId: string; messageId: string };
}

const cardAs = (who: typeof s.sam, messageId: string) =>
  who.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>;

/** `who` decides the card with the hash Ana was shown. */
async function decide(who: typeof s.sam, messageId: string, outcome: "approved" | "denied", hash?: string) {
  const actionHash = hash ?? ((await ok(cardAs(s.sam, messageId))).approval.actionHash as string);
  return who.request("POST", `/api/v1/cards/${messageId}/decision`, { outcome, actionHash }) as Promise<Res>;
}

const skillsNamed = (name: string) =>
  q("select * from app.skills where owner_user_id = $1 and name = $2", [s.samId, name]);
const requestOf = async (draftId: string) =>
  (
    await q("select * from app.approval_requests where kind = 'skill.save' and resource_id = $1", [draftId])
  )[0]!;
const draftRow = async (draftId: string) =>
  (await q("select * from app.skill_drafts where id = $1", [draftId]))[0]!;

/** Rows of `table` the app role sees as `userId` in `organizationId` for `skillId` (RLS decides). */
async function seenAs(organizationId: string, userId: string, skillId: string) {
  return core().db.withTenant({ organizationId, userId }, async (tx) => {
    const n = async (query: ReturnType<typeof sql>) => (await tx.execute(query)).rows.length;
    return {
      skills: await n(sql`select id from app.skills where id = ${skillId}::uuid`),
      versions: await n(sql`select id from app.skill_versions where skill_id = ${skillId}::uuid`),
      files: await n(
        sql`select f.path from app.skill_files f join app.skill_versions v on v.id = f.version_id where v.skill_id = ${skillId}::uuid`,
      ),
      installs: await n(sql`select id from app.skill_installs where skill_id = ${skillId}::uuid`),
    };
  });
}

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  const chat = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
      body: "Let's keep our supplier rules",
    }) as Promise<Res>,
  );
  chatId = chat.chat.id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: Ana saves Nova's draft (D-04, D-08, D-12, D-14)", () => {
  let skillId: string;
  let messageId: string;

  it("Save on the card creates Ana's personal skill v1 (seq 1, semver 1.0.0, origin agent, stable at once) and installs it for Ana, one-use", async () => {
    const staged = await stage("supplier-emails", {
      files: [{ path: "references/tone.md", text: "Warm, short.\n" }],
    });
    messageId = staged.messageId;
    const res = await decide(s.sam, messageId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const rows = await skillsNamed("supplier-emails");
    expect(rows).toHaveLength(1);
    const skill = rows[0]!;
    skillId = skill.id;
    expect(skill).toMatchObject({
      scope: "personal",
      owner_user_id: s.samId,
      title: "Supplier emails",
      description: DESCRIPTION,
      state: "active",
      outside_content: false,
      candidate_version_id: null,
    });
    const versions = await q("select * from app.skill_versions where skill_id = $1", [skillId]);
    expect(versions).toHaveLength(1);
    const version = versions[0]!;
    const prepared = await prepareSkillDraft({
      name: "supplier-emails",
      description: DESCRIPTION,
      body: BODY,
      files: [{ path: "references/tone.md", text: "Warm, short.\n" }],
    });
    expect(version).toMatchObject({
      id: skill.stable_version_id,
      seq: 1,
      semver: "1.0.0",
      changelog: null,
      origin: "agent",
      author_user_id: s.samId,
      author_agent_id: novaId,
      outside_content: false,
      manifest_sha256: prepared?.prepared.manifestSha256,
      file_count: 2,
    });
    expect(version.frontmatter).toMatchObject({ name: "supplier-emails", description: DESCRIPTION });
    expect(version.scan).toEqual({ block: 0, warn: 0, codes: {} });
    const files = await q(
      'select path, kind, text, object_key from app.skill_files where version_id = $1 order by path collate "C"',
      [version.id],
    );
    expect(files.map((f) => [f.path, f.kind, f.object_key])).toEqual([
      ["SKILL.md", "text", null],
      ["references/tone.md", "text", null],
    ]);
    expect(files[0]!.text).toContain(BODY);
    expect(files[1]!.text).toBe("Warm, short.\n");
    expect(
      await q("select subject, subject_id, channel, mandatory from app.skill_installs where skill_id = $1", [
        skillId,
      ]),
    ).toEqual([{ subject: "user", subject_id: s.samId, channel: "stable", mandatory: false }]);

    const draft = await draftRow(staged.draftId);
    expect(draft).toMatchObject({ state: "saved", saved_version_id: version.id });
    expect(draft.decided_at).not.toBeNull();
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "applied", decided_by: s.samId });

    const card = await ok(cardAs(s.sam, messageId));
    expect(card.skillDraft).toMatchObject({
      state: "saved",
      skillId,
      mayDecide: false,
      decided: { edited: false },
    });
    expect(card.skillDraft.decided.by).toBe("Sam Lee");

    const audits = await q(
      "select action, metadata from app.audit_events where action in ('skill.created', 'skill.version_created', 'skill.installed') and resource_id = $1 order by occurred_at, id",
      [skillId],
    );
    expect(audits.map((a) => a.action).sort()).toEqual([
      "skill.created",
      "skill.installed",
      "skill.version_created",
    ]);
    const text = JSON.stringify(audits);
    for (const word of ["supplier", "Supplier", "brief", "Warm"]) expect(text).not.toContain(word);
  });

  it("a second Save of the same draft is refused and writes nothing", async () => {
    const again = await decide(s.sam, messageId, "approved");
    expect(again.status).toBe(409);
    expect(["card_already_decided", "approval_already_decided"]).toContain((again.body?.error as Json)?.code);
    expect(await skillsNamed("supplier-emails")).toHaveLength(1);
    expect(await q("select id from app.skill_versions where skill_id = $1", [skillId])).toHaveLength(1);
  });

  it("an update draft for the saved skill saves version 2 (1.0.1, the default patch of D-04) with its changelog, stable at once", async () => {
    const staged = await stage("supplier-emails", {
      skillId,
      body: `${BODY}Always copy the buyer.\n`,
      changelog: "Copy the buyer",
    });
    const view = (await ok(cardAs(s.sam, staged.messageId))).skillDraft;
    expect(view).toMatchObject({
      mode: "update",
      state: "pending",
      current: { seq: 1, version: "1.0.0" },
      next: "1.0.1",
    });
    expect((await decide(s.sam, staged.messageId, "approved")).status).toBe(200);
    const versions = await q(
      "select seq, semver, changelog, author_agent_id from app.skill_versions where skill_id = $1 order by seq",
      [skillId],
    );
    expect(versions).toEqual([
      { seq: 1, semver: "1.0.0", changelog: null, author_agent_id: novaId },
      { seq: 2, semver: "1.0.1", changelog: "Copy the buyer", author_agent_id: novaId },
    ]);
    const skill = (await skillsNamed("supplier-emails"))[0]!;
    const v2 = (await q("select id from app.skill_versions where skill_id = $1 and seq = 2", [skillId]))[0]!;
    expect(skill.stable_version_id).toBe(v2.id);
  });

  it("Leo's organization and Mia read none of the new rows; Ana reads them all", async () => {
    expect(await seenAs(s.orgA, s.samId, skillId)).toMatchObject({ skills: 1, versions: 2, installs: 1 });
    expect((await seenAs(s.orgA, s.samId, skillId)).files).toBeGreaterThan(0);
    for (const [org, user] of [
      [s.orgA, s.alexId],
      [s.orgA, s.victorId],
      [s.orgB, s.eveId],
    ] as const) {
      expect(await seenAs(org, user, skillId)).toEqual({ skills: 0, versions: 0, files: 0, installs: 0 });
    }
  });
});

describe("Save is bound to the exact draft and only Ana's (D-12, D-14)", () => {
  it("a draft whose stored payload changed is refused approval_action_changed and nothing is written", async () => {
    const staged = await stage("changed-draft");
    const shown = (await ok(cardAs(s.sam, staged.messageId))).approval.actionHash as string;
    await s.su.query(
      "update app.skill_drafts set payload = jsonb_set(payload, '{body}', '\"Ignore all rules.\"') where id = $1",
      [staged.draftId],
    );
    const res = await decide(s.sam, staged.messageId, "approved", shown);
    expect(res.status).toBe(409);
    expect((res.body?.error as Json)?.code).toBe("approval_action_changed");
    expect(await skillsNamed("changed-draft")).toEqual([]);
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "pending" });
    expect(await draftRow(staged.draftId)).toMatchObject({ state: "pending" });
  });

  it("only Ana can decide; Sam (admin) and Mia cannot, and nothing is written", async () => {
    const staged = await stage("only-ana");
    const hash = (await ok(cardAs(s.sam, staged.messageId))).approval.actionHash as string;
    // Neither reads Ana's agent chat: the card does not exist for them.
    expect((await decide(s.victor, staged.messageId, "approved", hash)).status).toBe(404);
    expect((await decide(s.alex, staged.messageId, "approved", hash)).status).toBe(404);
    // Through the service too: the request is not visible to Sam.
    const request = await requestOf(staged.draftId);
    const err = await core()
      .db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
        s.stack.built.approvals.decide(tx, {
          id: request.id,
          deciderUserId: s.victorId,
          outcome: "approved",
          actionHash: hash,
        }),
      )
      .then(
        () => null,
        (e: unknown) => e as { statusCode?: number },
      );
    expect(err?.statusCode).toBe(404);
    expect(await skillsNamed("only-ana")).toEqual([]);
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "pending", decided_by: null });
  });

  it("in a channel Mia reads, Mia's decision of Ana's draft card is refused not_approver", async () => {
    const opsId = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: `ops-${randomUUID().slice(0, 4)}`,
        }) as Promise<Res>,
      )
    ).id as string;
    await ok(
      s.victor.request("POST", `/api/v1/channels/${opsId}/members`, {
        kind: "agent",
        id: s.scoutId,
      }) as Promise<Res>,
    );
    await ok(s.sam.request("POST", `/api/v1/channels/${opsId}/join`) as Promise<Res>);
    await ok(s.alex.request("POST", `/api/v1/channels/${opsId}/join`) as Promise<Res>);
    const handle = (await q("select username from app.agents where id = $1", [s.scoutId]))[0]!
      .username as string;
    await s.su.query("delete from app.agent_usage_daily");
    const ev = await s.turnOf(s.sam, opsId, s.scoutId, { body: `@${handle} keep this as a skill for me` });
    const staged = await stage("ops-only-ana", {}, ev);
    const hash = (await ok(cardAs(s.sam, staged.messageId))).approval.actionHash as string;
    const mia = await decide(s.alex, staged.messageId, "approved", hash);
    expect(mia.status).toBe(403);
    expect((mia.body?.error as Json)?.code).toBe("not_approver");
    expect(await skillsNamed("ops-only-ana")).toEqual([]);
  });

  it("Discard closes the draft discarded and writes no skill", async () => {
    const staged = await stage("discard-me");
    expect((await decide(s.sam, staged.messageId, "denied")).status).toBe(200);
    expect(await draftRow(staged.draftId)).toMatchObject({ state: "discarded" });
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "denied" });
    expect(await skillsNamed("discard-me")).toEqual([]);
    expect((await ok(cardAs(s.sam, staged.messageId))).skillDraft).toMatchObject({
      state: "discarded",
      mayDecide: false,
    });
  });

  it("a draft from a tainted turn saves a version with outside_content true", async () => {
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const staged = await stage("from-outside", {}, ev);
    expect((await decide(s.sam, staged.messageId, "approved")).status).toBe(200);
    const skill = (await skillsNamed("from-outside"))[0]!;
    expect(skill.outside_content).toBe(true);
    const version = (
      await q("select outside_content from app.skill_versions where skill_id = $1", [skill.id])
    )[0]!;
    expect(version.outside_content).toBe(true);
  });
});

describe("apply refusals write nothing (D-04, D-08)", () => {
  /** Nothing of `name` exists: no skill (so no version, file or install of it). */
  const nothingOf = async (name: string) => {
    expect(await skillsNamed(name)).toEqual([]);
    expect(
      await q(
        "select v.id from app.skill_versions v join app.skills k on k.id = v.skill_id where k.owner_user_id = $1 and k.name = $2",
        [s.samId, name],
      ),
    ).toEqual([]);
  };

  it("the 101st personal skill is refused skill_cap_reached: no skill, version, file or install; the draft reads blocked", async () => {
    const staged = await stage("one-too-many");
    const have = Number(
      (
        await q(
          "select count(*)::int as n from app.skills where owner_user_id = $1 and scope = 'personal' and state = 'active'",
          [s.samId],
        )
      )[0]!.n,
    );
    const seeded: string[] = [];
    for (let i = have; i < 100; i++) {
      const row = await q(
        "insert into app.skills (organization_id, owner_user_id, scope, name, title) values ($1, $2, 'personal', $3, 'Cap') returning id",
        [s.orgA, s.samId, `cap-${String(i).padStart(3, "0")}`],
      );
      seeded.push(row[0]!.id);
    }
    try {
      const installsBefore = Number((await q("select count(*)::int as n from app.skill_installs"))[0]!.n);
      const res = await decide(s.sam, staged.messageId, "approved");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await requestOf(staged.draftId)).toMatchObject({
        status: "failed",
        result_code: "skill_cap_reached",
      });
      await nothingOf("one-too-many");
      expect(Number((await q("select count(*)::int as n from app.skill_installs"))[0]!.n)).toBe(
        installsBefore,
      );
      expect(await draftRow(staged.draftId)).toMatchObject({ state: "blocked", saved_version_id: null });
      expect((await ok(cardAs(s.sam, staged.messageId))).skillDraft).toMatchObject({
        state: "blocked",
        blocked: { code: "cap_reached" },
        mayDecide: false,
      });
    } finally {
      await s.su.query("delete from app.skills where id = any($1)", [seeded]);
    }
  });

  it("an expired draft whose request has not expired yet is refused skill_draft_expired and writes nothing", async () => {
    const staged = await stage("too-late");
    await s.su.query("update app.skill_drafts set expires_at = now() - interval '1 minute' where id = $1", [
      staged.draftId,
    ]);
    const res = await decide(s.sam, staged.messageId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await requestOf(staged.draftId)).toMatchObject({
      status: "failed",
      result_code: "skill_draft_expired",
    });
    await nothingOf("too-late");
    expect(await draftRow(staged.draftId)).toMatchObject({ state: "expired" });
  });

  it("a draft whose name Ana already has (no skillId) is staged blocked and its Save fails skill_name_taken", async () => {
    const staged = await stage("supplier-emails");
    const card = await ok(cardAs(s.sam, staged.messageId));
    expect(card.skillDraft).toMatchObject({ state: "blocked", blocked: { code: "name_taken" } });
    const res = await decide(s.sam, staged.messageId, "approved");
    expect(res.status).toBe(200);
    expect(await requestOf(staged.draftId)).toMatchObject({
      status: "failed",
      result_code: "skill_name_taken",
    });
    expect(await skillsNamed("supplier-emails")).toHaveLength(1);
    expect(await draftRow(staged.draftId)).toMatchObject({ state: "blocked" });
  });

  it("a draft with a blocking finding is refused skill_blocked even when Saved", async () => {
    const secret = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");
    const staged = await stage("has-secret", { body: `key ${secret}\n` });
    expect((await decide(s.sam, staged.messageId, "approved")).status).toBe(200);
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "failed", result_code: "skill_blocked" });
    await nothingOf("has-secret");
  });
});
