import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, SKILL_DRAFT_FLAGS, SKILL_SENTENCES, type SkillRefusalCode } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.27-10 Task 1 (SKL-02; D-11, D-12, D-14, D-28, D-34, D-35, D-38): `POST /agent-channel/v1/skills/draft`
 * (`ocw_skill_draft`). Nova drafts a skill in Ana's agent chat: the API stages exactly one draft owned by Ana and posts
 * exactly one platform `skill_draft` card linked to a `skill.save` approval only Ana can decide; the card's per-viewer
 * view is Ana's alone; a blocking finding still stages the draft (blocked, named by code, file and line, never its
 * text); a tainted turn may draft (the card says so). Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owner of the personal agent Nova, set `ready`), Mia =
 * `s.alex` (standard member), Sam = `s.victor` (admin), Leo = `s.eve` (organization B, with its own cell token). Scout is
 * organization A's team bot.
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;

const TOOL = BUILTIN_TOOLS.skillDraft;
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

/** A detector-blocked key, assembled so no scanner reads it as a real one. */
const SECRET = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");
const DESCRIPTION = "How we write to suppliers-canary: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief-canary. Name the order number.\n";

const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

/** A delivered Nova turn in Ana's agent chat (the turn budget cleared first: this file runs many turns). */
async function novaTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const turn = await s.turnOf(s.sam, chatId, novaId, { body: `a skill please ${randomUUID().slice(0, 6)}` });
  expect(turn.turn.tools).toContain(TOOL);
  expect(turn.turn.toolFlags[TOOL]).toEqual(SKILL_DRAFT_FLAGS);
  return turn;
}

const draft = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/skills/draft",
    { eventId: ev.eventId, name: "supplier-emails", description: DESCRIPTION, body: BODY, ...extra },
    ...(token ? [token] : []),
  );

const toolCalls = async (eventId: string) =>
  q(
    "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
    [eventId, TOOL],
  );

const draftsOf = async (eventId: string) =>
  q("select * from app.skill_drafts where event_id = $1", [eventId]);

/** Ana's card as the REST snapshot shows it to `who`. */
const cardAs = (who: typeof s.sam, messageId: string) =>
  who.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>;

/** Rows of `skill_drafts` the app role sees as `userId` in `organizationId` (RLS decides). */
const draftsSeenAs = (organizationId: string, userId: string | null) =>
  core().db.withTenant({ organizationId, userId }, async (tx) => {
    const res = await tx.execute(sql`select id from app.skill_drafts`);
    return res.rows.length;
  });

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  const chat = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
      body: "Let's write down how we email suppliers",
    }) as Promise<Res>,
  );
  chatId = chat.chat.id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: Nova drafts a skill for Ana (D-11, D-12, D-14)", () => {
  it("Nova's ocw_skill_draft for Ana stages one draft and posts one platform skill_draft card in Ana's agent chat, audited skill.draft_posted with ids only", async () => {
    const ev = await novaTurn();
    const res = await draft(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      draftId: expect.any(String),
      messageId: expect.any(String),
      state: "pending",
    });
    const { draftId, messageId } = res.body as { draftId: string; messageId: string };

    // One draft, Ana's, pending, 14 days.
    const rows = await draftsOf(ev.eventId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      id: draftId,
      owner_user_id: s.samId,
      agent_id: novaId,
      conversation_id: chatId,
      message_id: messageId,
      state: "pending",
      tainted: false,
      skill_id: null,
    });
    const days = (new Date(row.expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);
    expect(row.payload).toEqual({
      name: "supplier-emails",
      title: "Supplier emails",
      description: DESCRIPTION,
      body: BODY,
      files: [],
      changelog: null,
    });
    expect(row.draft_sha256).toMatch(/^[0-9a-f]{64}$/);

    // One skill.save request for Ana, by Nova, linked to the card.
    const requests = await q(
      "select * from app.approval_requests where kind = 'skill.save' and resource_id = $1",
      [draftId],
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      id: row.approval_request_id,
      status: "pending",
      mode: "server_apply",
      resource_type: "skill_draft",
      requested_for_user_id: s.samId,
      requested_by_agent_id: novaId,
      card_message_id: messageId,
    });
    expect(new Date(requests[0]!.expires_at).getTime()).toBe(new Date(row.expires_at).getTime());

    // One platform-owned skill_draft card in the chat.
    const cards = await q(
      "select message_id, conversation_id, kind, platform_owned, title from app.message_cards where kind = 'skill_draft' and conversation_id = $1",
      [chatId],
    );
    expect(cards).toEqual([
      {
        message_id: messageId,
        conversation_id: chatId,
        kind: "skill_draft",
        platform_owned: true,
        title: "New skill: Supplier emails",
      },
    ]);

    // One allowed call, audited with ids only.
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
    const posted = await q(
      "select actor_kind, agent_id, user_id, metadata from app.audit_events where action = 'skill.draft_posted' and resource_id = $1",
      [draftId],
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ actor_kind: "agent", agent_id: novaId, user_id: s.samId });
    const metadata = posted[0]!.metadata as Json;
    for (const key of Object.keys(metadata)) {
      expect(["draftId", "agentId", "conversationId", "fileCount", "bytes", "mode", "blockedCode"]).toContain(
        key,
      );
    }
    expect(metadata).toMatchObject({
      draftId,
      agentId: novaId,
      conversationId: chatId,
      fileCount: 1,
      mode: "new",
    });
    expect(metadata.blockedCode).toBeUndefined();
    const audits = JSON.stringify(
      await q("select metadata from app.audit_events where metadata::text like $1", ["%canary%"]),
    );
    expect(audits).toBe("[]");

    // Ana's card: the platform view, hers to decide.
    const card = await ok(cardAs(s.sam, messageId));
    expect(card).toMatchObject({
      kind: "skill_draft",
      platformOwned: true,
      title: "New skill: Supplier emails",
    });
    expect(card.approval).toMatchObject({ status: "pending", display: "exact", kind: "skill.save" });
    expect(card.actions).toEqual([]);
    expect(card.skillDraft).toMatchObject({
      draftId,
      mode: "new",
      state: "pending",
      title: "Supplier emails",
      name: "supplier-emails",
      description: DESCRIPTION,
      body: BODY,
      current: null,
      next: "1.0.0",
      changelog: null,
      findings: [],
      outsideContent: false,
      skillId: null,
      mayDecide: true,
    });
    expect(card.skillDraft.files).toEqual([{ path: "SKILL.md", bytes: expect.any(Number) }]);
    expect(card.skillDraft.blocked).toBeUndefined();
  });

  it("a draft with a blocking finding posts the card in the blocked state with the code, file and line and no text", async () => {
    const ev = await novaTurn();
    // The secret is on line 4 of the body: SKILL.md line 9 (four frontmatter lines and a blank line come first).
    const res = await draft(ev, { name: "vendor-keys", body: `One\nTwo\nThree\nkey ${SECRET}\n` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ok: true, state: "blocked" });
    const { draftId, messageId } = res.body as { draftId: string; messageId: string };
    expect((await draftsOf(ev.eventId))[0]).toMatchObject({ state: "blocked" });

    const card = await ok(cardAs(s.sam, messageId));
    expect(card.skillDraft).toMatchObject({
      state: "blocked",
      blocked: { code: "secret", path: "SKILL.md", line: 9 },
      // 07.27-25: only a pending draft is decided from its card; a blocked one is fixed through Edit.
      mayDecide: false,
    });
    // The view carries no finding text; only the person's own body (the draft as written) holds it.
    expect(JSON.stringify({ ...card.skillDraft, body: "" })).not.toContain(SECRET.slice(8));
    expect(JSON.stringify(card.skillDraft.blocked)).not.toContain(SECRET.slice(8));
    const posted = await q(
      "select metadata from app.audit_events where action = 'skill.draft_posted' and resource_id = $1",
      [draftId],
    );
    expect(posted[0]?.metadata).toMatchObject({ blockedCode: "secret" });
    const leaked = await q("select action from app.audit_events where metadata::text like $1", [
      `%${SECRET.slice(8)}%`,
    ]);
    expect(leaked).toEqual([]);
    const findings = (await draftsOf(ev.eventId))[0]!.findings;
    expect(findings).toEqual([{ code: "secret", severity: "block", path: "SKILL.md", line: 9, count: 1 }]);
  });

  it("a draft from a tainted turn is staged pending with the outside-content strip in Ana's view", async () => {
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const res = await draft(ev, { name: "tainted-notes" });
    expect(res.body).toMatchObject({ ok: true, state: "pending" });
    const { messageId } = res.body as { messageId: string };
    expect((await draftsOf(ev.eventId))[0]).toMatchObject({ tainted: true });
    const card = await ok(cardAs(s.sam, messageId));
    expect(card.skillDraft).toMatchObject({ state: "pending", outsideContent: true });
    expect(card.approval.warnings).toEqual([
      "Nova wrote this after reading outside content. Check every line before you save.",
    ]);
    const audit = await q(
      "select metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
      [TOOL, ev.eventId],
    );
    expect(audit[0]?.metadata).toMatchObject({ outsideContent: true });
  });

  it("refusals write no draft: a reserved name, an invalid draft (21 extra files), a name with no files of its own", async () => {
    const before = Number((await q("select count(*)::int as n from app.skill_drafts"))[0]!.n);
    const reserved = await novaTurn();
    expect((await draft(reserved, { name: "about-ocw" })).body).toEqual(refusalOf("skill_name_reserved"));
    expect((await draft(reserved, { name: "onboarding" })).body).toEqual(refusalOf("skill_name_reserved"));

    const invalid = await novaTurn();
    const files = Array.from({ length: 21 }, (_, i) => ({ path: `references/f${i}.md`, text: "x\n" }));
    expect((await draft(invalid, { files })).body).toEqual(refusalOf("skill_invalid"));
    // An oversized body is a refusal too, never a 400.
    expect((await draft(invalid, { body: "x".repeat(70_000) })).body).toEqual(refusalOf("skill_invalid"));
    // A skill the human does not maintain.
    expect((await draft(invalid, { skillId: randomUUID(), changelog: "Tone rules" })).body).toEqual(
      refusalOf("skill_not_maintainer"),
    );

    expect(Number((await q("select count(*)::int as n from app.skill_drafts"))[0]!.n)).toBe(before);
    expect(await toolCalls(reserved.eventId)).toEqual([
      { decision: "denied", reason: "skill_name_reserved" },
      { decision: "denied", reason: "skill_name_reserved" },
    ]);
    expect(await toolCalls(invalid.eventId)).toEqual([
      { decision: "denied", reason: "skill_invalid" },
      { decision: "denied", reason: "skill_invalid" },
      { decision: "denied", reason: "skill_not_maintainer" },
    ]);
  });
});

describe("nobody else sees the draft (D-06, D-21, D-37)", () => {
  it("Mia reads no card view and Leo's org sees no draft", async () => {
    const ev = await novaTurn();
    const res = await draft(ev, { name: "private-notes" });
    const { messageId } = res.body as { messageId: string };

    // Mia cannot read Ana's agent chat at all; Sam (admin) neither.
    expect((await cardAs(s.alex, messageId)).status).toBe(404);
    expect((await cardAs(s.victor, messageId)).status).toBe(404);
    // The provider composes nothing for them.
    const provider = core().chatAgent.cardViews().get("skill_draft");
    for (const viewer of [s.alexId, s.victorId]) {
      const views = await core().db.withTenant({ organizationId: s.orgA, userId: viewer }, (tx) =>
        provider!.viewsOf(tx, [messageId], viewer),
      );
      expect(views.size).toBe(0);
    }

    // RLS: only Ana reads drafts; Mia, Sam, a user-less session and Leo's organization read none.
    expect(await draftsSeenAs(s.orgA, s.samId)).toBeGreaterThan(0);
    expect(await draftsSeenAs(s.orgA, s.alexId)).toBe(0);
    expect(await draftsSeenAs(s.orgA, s.victorId)).toBe(0);
    expect(await draftsSeenAs(s.orgA, null)).toBe(0);
    expect(await draftsSeenAs(s.orgB, s.eveId)).toBe(0);
  });

  it("in a channel Ana and Mia read, Scout's draft card for Ana carries no view for Mia", async () => {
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
    expect(ev.turn.tools).toContain(TOOL);
    const res = await draft(ev, { name: "ops-checklist" });
    expect(res.body).toMatchObject({ ok: true, state: "pending" });
    const { messageId } = res.body as { messageId: string };
    expect((await draftsOf(ev.eventId))[0]).toMatchObject({ owner_user_id: s.samId, conversation_id: opsId });

    const ana = await ok(cardAs(s.sam, messageId));
    expect(ana.skillDraft).toMatchObject({ state: "pending", mayDecide: true });
    const mia = await ok(cardAs(s.alex, messageId));
    expect(mia.kind).toBe("skill_draft");
    expect(mia.skillDraft ?? null).toBeNull();
    expect(JSON.stringify(mia)).not.toContain("canary");
    expect(mia.viewerCan ?? []).not.toContain("decide");
  });

  it("a cross-tenant eventId is refused unknown_turn and writes nothing", async () => {
    const ev = await novaTurn();
    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const foreign = await draft(ev, { name: "foreign" }, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await draftsOf(ev.eventId)).toEqual([]);
  });
});

describe("a built-in catalog skill is never drafted as an update (07.45-05, D-14)", () => {
  it("Nova's update draft of meeting-notes is refused skill_catalog_read_only and stages nothing", async () => {
    await core().db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
      core().jobs.sendInTx(tx, "skills.catalog_sync", { organizationId: s.orgA }),
    );
    expect(await core().jobs.drain("skills.catalog_sync")).toBeGreaterThanOrEqual(1);
    const [catalog] = await q(
      "select id from app.skills where organization_id = $1 and catalog_key = 'meeting-notes'",
      [s.orgA],
    );
    expect(catalog?.id).toBeTruthy();
    const versions = await q("select count(*)::int as n from app.skill_versions where skill_id = $1", [
      catalog!.id,
    ]);

    const ev = await novaTurn();
    const refused = await draft(ev, {
      name: "meeting-notes",
      skillId: catalog!.id,
      changelog: "Shorter agenda",
    });
    expect(refused.body).toEqual(refusalOf("skill_catalog_read_only"));
    expect(await draftsOf(ev.eventId)).toEqual([]);
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "skill_catalog_read_only" }]);
    expect(
      await q("select count(*)::int as n from app.skill_versions where skill_id = $1", [catalog!.id]),
    ).toEqual(versions);
  });
});
