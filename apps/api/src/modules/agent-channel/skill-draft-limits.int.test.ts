import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  MAX_TOOL_CALLS_PER_TURN,
  SKILL_SENTENCES,
  type SkillRefusalCode,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { seedMembership, seedSkill, seedUnit } from "../../testing-skills";

/**
 * 07.27-25 Task 1 (SKL-02; D-11, D-12, D-14, D-35): the limits and refusals of `POST /agent-channel/v1/skills/draft`
 * (`ocw_skill_draft`). A bot drafts at most one skill per turn and ten per person in 24 hours; an update names only a
 * personal skill the turn's human maintains; a system skill's name, a binary file and 21 files are refused. Every
 * refusal is a closed code with its fixed sentence, one denied claim with ids only, and stages nothing. A secret stages
 * the draft blocked, named by code, file and line, and no answer, view, audit row or log line carries it. Real
 * PostgreSQL, Redis and pg-boss.
 *
 * Cast (07.27-10's, on `startSandboxStack`): Ana = `s.sam` (standard member, owner of the personal agent Nova), Mia =
 * `s.alex` (standard member, owner of her own personal agent Mira), Sam = `s.victor` (admin), Leo = `s.eve`
 * (organization B). The sandbox stack has no Lia: Sales is seeded here with Mia as its lead and Ana as a member, so the
 * Sales skill is readable by Ana and maintained by Mia (as the plan's Lia does).
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
let miraId: string;
let miaChatId: string;

const TOOL = BUILTIN_TOOLS.skillDraft;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

/** A detector-blocked key, assembled so no scanner reads it as a real one. */
const SECRET = ["sk", "ant", "api03", "Lm4Qx7Rt2Vb9Nc5Kd8Fg1Hj6Wp3"].join("-");
const SECRET_TAIL = SECRET.slice(12);
const DESCRIPTION = "How we write to suppliers: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief. Name the order number.\n";

const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

async function turnIn(who: typeof s.sam, chat: string, agentId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const turn = await s.turnOf(who, chat, agentId, { body: `a skill please ${randomUUID().slice(0, 6)}` });
  expect(turn.turn.tools).toContain(TOOL);
  return turn;
}
const novaTurn = () => turnIn(s.sam, chatId, novaId);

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
const deniedAudits = async (eventId: string) =>
  q(
    "select result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2 and result = 'denied' order by occurred_at, id",
    [TOOL, eventId],
  );
const draftsOf = async (eventId: string) =>
  q("select * from app.skill_drafts where event_id = $1", [eventId]);
const draftCount = async () => Number((await q("select count(*)::int as n from app.skill_drafts"))[0]!.n);
const cardsOf = async (eventId: string) =>
  q(
    "select c.message_id from app.message_cards c join app.skill_drafts d on d.message_id = c.message_id where d.event_id = $1",
    [eventId],
  );

/** Every draft Ana has made so far leaves the 24-hour window (so a test starts with her full daily allowance). */
const ageAnasDrafts = () =>
  s.su.query(
    "update app.skill_drafts set created_at = now() - interval '25 hours' where owner_user_id = $1",
    [s.samId],
  );

/** The refusal's one denied claim carries ids and the code only. */
async function expectDeniedClaim(eventId: string, code: SkillRefusalCode) {
  const audits = await deniedAudits(eventId);
  const last = audits.at(-1)?.metadata as Json | undefined;
  expect(last).toMatchObject({ eventId, code, reason: code });
  for (const key of Object.keys(last ?? {})) {
    expect(["tool", "sourceKind", "sourceId", "target", "reason", "eventId", "code"]).toContain(key);
  }
}

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  const mira = await ok(s.alex.request("POST", "/api/v1/agents/personal", { name: "Mira" }) as Promise<Res>);
  miraId = mira.agent.id;
  expect((await s.cell(`/agents/${miraId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "Let's write down our rules",
      }) as Promise<Res>,
    )
  ).chat.id;
  miaChatId = (
    await ok(s.alex.request("POST", `/api/v1/agents/${miraId}/chats`, { body: "Mine too" }) as Promise<Res>)
  ).chat.id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("turn and daily limits (D-11, D-35)", () => {
  it("a second draft in one turn answers skill_draft_turn_limit: still one draft and one card, one denied claim with ids only", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    expect((await draft(ev, { name: "first-of-turn" })).body).toMatchObject({ ok: true, state: "pending" });
    const second = await draft(ev, { name: "second-of-turn" });
    expect(second.status).toBe(200);
    expect(second.body).toEqual(refusalOf("skill_draft_turn_limit"));
    expect(await draftsOf(ev.eventId)).toHaveLength(1);
    expect(await cardsOf(ev.eventId)).toHaveLength(1);
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "allowed", reason: null },
      { decision: "denied", reason: "skill_draft_turn_limit" },
    ]);
    await expectDeniedClaim(ev.eventId, "skill_draft_turn_limit");
  });

  it("the 11th draft in a day answers skill_draft_daily_limit; a draft aged 25 hours no longer counts; Mia's drafts do not count against Ana's", async () => {
    await ageAnasDrafts();
    const accepted: string[] = [];
    for (let i = 0; i < STORE_SKILL_LIMITS.draftsPerDay; i++) {
      const res = await draft(await novaTurn(), { name: `daily-${i}` });
      expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, state: "pending" });
      accepted.push((res.body as { draftId: string }).draftId);
    }
    const before = await draftCount();
    const eleventh = await novaTurn();
    expect((await draft(eleventh, { name: "daily-10" })).body).toEqual(refusalOf("skill_draft_daily_limit"));
    expect(await draftCount()).toBe(before);
    expect(await toolCalls(eleventh.eventId)).toEqual([
      { decision: "denied", reason: "skill_draft_daily_limit" },
    ]);
    await expectDeniedClaim(eleventh.eventId, "skill_draft_daily_limit");

    // Mia, at the same time, drafts for herself: her own count.
    const mias = await draft(await turnIn(s.alex, miaChatId, miraId), { name: "mias-own" });
    expect(mias.body).toMatchObject({ ok: true, state: "pending" });

    // One of Ana's drafts leaves the window: the next is accepted, and the one after is refused again.
    await s.su.query("update app.skill_drafts set created_at = now() - interval '25 hours' where id = $1", [
      accepted[0],
    ]);
    expect((await draft(await novaTurn(), { name: "daily-11" })).body).toMatchObject({
      ok: true,
      state: "pending",
    });
    expect((await draft(await novaTurn(), { name: "daily-12" })).body).toEqual(
      refusalOf("skill_draft_daily_limit"),
    );
  });

  it("two concurrent drafts of one turn: exactly one is staged (the limits are counted under the asker's lock)", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    const both = await Promise.all([draft(ev, { name: "race-a" }), draft(ev, { name: "race-b" })]);
    const bodies = both.map((r) => r.body as Json);
    expect(bodies.filter((b) => b.ok === true)).toHaveLength(1);
    expect(bodies.filter((b) => b.ok === false)).toEqual([refusalOf("skill_draft_turn_limit")]);
    expect(await draftsOf(ev.eventId)).toHaveLength(1);
  });
});

describe("OCW-008: the turn limit means a draft of this turn, nothing else", () => {
  it("a turn that already spent its tool calls (the cap) still drafts: the draft has its own cap of one, and the turn's count is unchanged", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tool_calls = $2 where event_id = $1", [
      ev.eventId,
      MAX_TOOL_CALLS_PER_TURN,
    ]);
    const res = await draft(ev, { name: "after-eight-calls" });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, state: "pending" });
    expect(await draftsOf(ev.eventId)).toHaveLength(1);
    const [turn] = await q("select tool_calls from app.agent_turns where event_id = $1", [ev.eventId]);
    expect(turn?.tool_calls).toBe(MAX_TOOL_CALLS_PER_TURN);
    // A second, different draft of that turn is still the turn limit.
    expect((await draft(ev, { name: "second-after-eight" })).body).toEqual(
      refusalOf("skill_draft_turn_limit"),
    );
  });

  it("a retried identical call (a lost answer) answers the same draft and card, never the turn limit", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    const first = await draft(ev, { name: "retried-draft" });
    expect(first.body).toMatchObject({ ok: true, state: "pending" });
    const again = await draft(ev, { name: "retried-draft" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await draftsOf(ev.eventId)).toHaveLength(1);
    expect(await cardsOf(ev.eventId)).toHaveLength(1);
    // Two identical concurrent calls: one draft, both answers the same card.
    const ev2 = await novaTurn();
    const both = await Promise.all([
      draft(ev2, { name: "racing-same" }),
      draft(ev2, { name: "racing-same" }),
    ]);
    expect(both[0]?.body).toMatchObject({ ok: true });
    expect(both[1]?.body).toEqual(both[0]?.body);
    expect(await draftsOf(ev2.eventId)).toHaveLength(1);
  });

  it("a turn refused for another reason (a Work Zone session's output was read) says so, not 'already drafted'", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set session_output_read = true where event_id = $1", [
      ev.eventId,
    ]);
    const res = await draft(ev, { name: "after-session-output" });
    expect(res.body).toEqual(refusalOf("skill_draft_unavailable"));
    expect(await draftsOf(ev.eventId)).toEqual([]);
  });
});

describe("refusals stage nothing (D-12, D-14)", () => {
  it("skillId of a skill Ana does not maintain answers skill_not_maintainer: the Sales skill, Mia's personal skill, a random id and a team skill Ana leads", async () => {
    await ageAnasDrafts();
    const sales = await seedUnit(s.su, { org: s.orgA, name: `Sales ${randomUUID().slice(0, 4)}` });
    await seedMembership(s.su, { org: s.orgA, unitId: sales, userId: s.alexId, role: "lead" });
    await seedMembership(s.su, { org: s.orgA, unitId: sales, userId: s.samId });
    const salesSkill = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.alexId,
      scope: "unit",
      unitId: sales,
      name: "sales-playbook",
    });
    const miasSkill = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.alexId,
      scope: "personal",
      name: "mia-notes",
    });
    // Ana leads Finance and maintains its skill: still not a personal skill of hers, so not an update she can draft.
    const finance = await seedUnit(s.su, { org: s.orgA, name: `Finance ${randomUUID().slice(0, 4)}` });
    await seedMembership(s.su, { org: s.orgA, unitId: finance, userId: s.samId, role: "lead" });
    const financeSkill = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "unit",
      unitId: finance,
      name: "finance-close",
    });

    const before = await draftCount();
    for (const [skillId, name] of [
      [salesSkill.skillId, "sales-playbook"],
      [miasSkill.skillId, "mia-notes"],
      [randomUUID(), "supplier-emails"],
      [financeSkill.skillId, "finance-close"],
    ] as const) {
      const ev = await novaTurn();
      const res = await draft(ev, { skillId, name, changelog: "Adds the follow-up rule" });
      expect(res.body, name).toEqual(refusalOf("skill_not_maintainer"));
      await expectDeniedClaim(ev.eventId, "skill_not_maintainer");
      // Ids only: the refusal does not even echo the skill id the model sent.
      expect(JSON.stringify(await deniedAudits(ev.eventId))).not.toContain(skillId);
    }
    expect(await draftCount()).toBe(before);
  });

  it("the names about-ocw and onboarding answer skill_name_reserved", async () => {
    const before = await draftCount();
    const ev = await novaTurn();
    expect((await draft(ev, { name: "about-ocw" })).body).toEqual(refusalOf("skill_name_reserved"));
    expect((await draft(ev, { name: "onboarding" })).body).toEqual(refusalOf("skill_name_reserved"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "skill_name_reserved" },
      { decision: "denied", reason: "skill_name_reserved" },
    ]);
    await expectDeniedClaim(ev.eventId, "skill_name_reserved");
    expect(await draftCount()).toBe(before);
  });

  it("21 files, a NUL character or an ELF header are refused skill_invalid", async () => {
    const before = await draftCount();
    const ev = await novaTurn();
    const files = Array.from({ length: 21 }, (_, i) => ({ path: `references/f${i}.md`, text: "x\n" }));
    expect((await draft(ev, { files })).body).toEqual(refusalOf("skill_invalid"));
    expect(
      (await draft(ev, { files: [{ path: "references/nul.md", text: "one\u0000two\n" }] })).body,
    ).toEqual(refusalOf("skill_invalid"));
    expect((await draft(ev, { body: "Body with a \u0000 inside\n" })).body).toEqual(
      refusalOf("skill_invalid"),
    );
    expect(
      (await draft(ev, { files: [{ path: "scripts/tool", text: "\u007fELF\u0002\u0001\u0001 binary" }] }))
        .body,
    ).toEqual(refusalOf("skill_invalid"));
    expect(await toolCalls(ev.eventId)).toEqual(
      Array.from({ length: 4 }, () => ({ decision: "denied", reason: "skill_invalid" })),
    );
    await expectDeniedClaim(ev.eventId, "skill_invalid");
    expect(await draftCount()).toBe(before);
  });

  it("a secret answers the card in the blocked state with file and line, and nothing carries the value", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    const res = await draft(ev, {
      name: "vendor-keys",
      files: [{ path: "references/keys.md", text: `# Keys\nprod ${SECRET}\n` }],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, state: "blocked" });
    expect(JSON.stringify(res.body)).not.toContain(SECRET_TAIL);
    const { messageId } = res.body as { messageId: string };
    expect((await draftsOf(ev.eventId))[0]).toMatchObject({ state: "blocked" });

    const card = await ok(s.sam.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>);
    expect(card.skillDraft).toMatchObject({
      state: "blocked",
      blocked: { code: "secret", path: "references/keys.md", line: 2 },
      mayDecide: false,
    });
    // The file is listed (path and size) without its text.
    expect(card.skillDraft.files).toContainEqual({ path: "references/keys.md", bytes: expect.any(Number) });
    expect(JSON.stringify(card)).not.toContain(SECRET_TAIL);
    const leaked = await q("select action from app.audit_events where metadata::text like $1", [
      `%${SECRET_TAIL}%`,
    ]);
    expect(leaked).toEqual([]);
    expect(
      JSON.stringify(await q("select * from app.agent_tool_calls where event_id = $1", [ev.eventId])),
    ).not.toContain(SECRET_TAIL);
    expect(s.logs.join("\n")).not.toContain(SECRET_TAIL);
  });

  it("a tainted turn may still draft: pending, with the outside-content strip", async () => {
    await ageAnasDrafts();
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const res = await draft(ev, { name: "from-outside" });
    expect(res.body).toMatchObject({ ok: true, state: "pending" });
    const card = await ok(
      s.sam.request("GET", `/api/v1/cards/${(res.body as Json).messageId}`) as Promise<Res>,
    );
    expect(card.skillDraft).toMatchObject({ state: "pending", outsideContent: true });
  });

  it("Leo's cell token with Ana's eventId answers 404 unknown_turn and writes nothing", async () => {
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
