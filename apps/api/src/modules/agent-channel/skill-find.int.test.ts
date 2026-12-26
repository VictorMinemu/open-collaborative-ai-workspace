import { randomUUID } from "node:crypto";
import {
  AgentChannelSkillFindResponse,
  BUILTIN_TOOLS,
  SKILL_FIND_LIMITS,
  SKILL_FIND_REFUSAL_SENTENCES,
  SKILL_FIND_SENTENCES,
} from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { type SkillsStack, syncCatalogFor } from "../../testing-skills";
import { type Catalog, catalogSkills } from "../skills";
import type { AgentTurnRow } from "./claim";
import { postSkillSuggestionCard, skillSuggestionPayloadOf } from "./skill-suggestion-card";

/**
 * Phase 07.45-18 (D-23, D-24, D-27, D-28, D-32; SKP-10, SKP-12; T-07.45-18-01 … -05): `POST
 * /agent-channel/v1/skills/find` (`ocw_skill_find`) on real PostgreSQL, Redis and pg-boss. Decided as the turn's human:
 * the live turn, the offer, the per-turn cap under the bot's advisory lock, the claim; then the candidates (catalog
 * rows she reads, minus her effective set, her dismissals and unlistable descriptions), the lexical ranking, and at
 * most one `skill_suggestion` card within 1 a turn and 10 a day. Audits and ledger rows carry ids and codes only.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard, owner of the personal agent Nova), Sam = `s.victor` (admin),
 * Scout = the stack's team bot (Ana's DM with it is `s.samDm`), Leo = `s.eve` (organization B).
 */

const TOOL = BUILTIN_TOOLS.skillFind;

let s: SandboxStack;
let novaId = "";
let novaDm = "";
let catalog: Catalog;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
/**
 * The production sync (job sent, queue drained: the boot's pending syncs of every organization run too), or, with
 * `direct`, the handler alone for one organization (organization B before organization A has any row).
 */
const sync = (org: string, direct?: Catalog) =>
  syncCatalogFor({ stack: s.stack } as SkillsStack, org, direct);
const anaId = () => s.samId;

/**
 * A new agent chat of Ana with Nova: each scenario gets its own conversation, so an undecided item on an earlier
 * scenario's card (D-27, never repeated in the same conversation) does not shape its card.
 */
async function newChat(): Promise<string> {
  await s.su.query("delete from app.agent_usage_daily");
  const chat = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
      body: `a new topic ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  return chat.chat.id as string;
}

/** Ana's turn with Nova in `conversationId` (a new agent chat by default); the tool added if the turn lacks it. */
async function novaTurn(conversationId?: string): Promise<Json> {
  const conversation = conversationId ?? (await newChat());
  await s.su.query("delete from app.agent_usage_daily");
  const ev = await s.turnOf(s.sam, conversation, novaId, {
    body: `which skills help? ${randomUUID().slice(0, 6)}`,
  });
  await offer(ev);
  return ev;
}

/** The plan-06 tool on the stored turn (the gate is Task 3's; this suite tests the route). */
const offer = (ev: Json) =>
  s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, TOOL],
  );

const find = async (ev: Json, body: Record<string, unknown>) => {
  const res = await s.cell("/skills/find", { eventId: ev.eventId, agentId: ev.agent.id, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return AgentChannelSkillFindResponse.parse(res.body);
};
const okFind = async (ev: Json, body: Record<string, unknown>) => {
  const answer = await find(ev, body);
  if (!answer.ok) throw new Error(`refused ${answer.code}`);
  return answer;
};

const toolCalls = async (eventId: string) =>
  q(
    "select decision, reason, status, target from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
    [eventId, TOOL],
  );

/** The suggestion cards a turn posted, oldest first, each with its stored items. */
async function cardsOf(eventId: string) {
  const rows = await q(
    `select c.message_id, c.fields from app.message_cards c join app.messages m on m.id = c.message_id
      where c.kind = 'skill_suggestion' and m.turn_event_id = $1 order by m.created_at, m.id`,
    [eventId],
  );
  return rows.map((r) => {
    const payload = skillSuggestionPayloadOf(r.fields as { label: string; value: string }[]);
    if (!payload) throw new Error("unreadable card payload");
    return { messageId: r.message_id as string, ...payload };
  });
}
const itemKeys = (card: { items: { itemKey: string }[] }) => card.items.map((i) => i.itemKey);

/** Every suggestion card of Ana's leaves the 24-hour window (the daily limit is kept out of unrelated cases). */
const ageCards = () =>
  s.su.query(
    `update app.messages set created_at = created_at - interval '25 hours'
      where id in (select message_id from app.message_cards where kind = 'skill_suggestion')`,
  );

const idOf = async (name: string, org = s.orgA) =>
  (await q("select id from app.skills where organization_id = $1 and catalog_key = $2", [org, name]))[0]
    ?.id as string;

/** A versions row is immutable (trigger): the test forces one through the superuser with triggers off, then restores. */
async function asImmutableBypass(text: string, values: unknown[]): Promise<void> {
  await s.su.query("begin");
  try {
    await s.su.query("set local session_replication_role = replica");
    await s.su.query(text, values);
    await s.su.query("commit");
  } catch (err) {
    await s.su.query("rollback");
    throw err;
  }
}

const resetAna = async () => {
  await s.su.query("delete from app.skill_installs where subject = 'user' and subject_id = $1", [anaId()]);
  await s.su.query("delete from app.skill_suggestion_dismissals where user_id = $1", [anaId()]);
};

beforeAll(async () => {
  s = await startSandboxStack();
  catalog = await catalogSkills();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  // Organization B is synced first: organization A must still see nothing of it.
  await sync(s.orgB, catalog);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("refusals before any search (T-07.45-18-05)", () => {
  it("an unknown event answers not_in_turn and is audited; no tool-call row", async () => {
    const eventId = randomUUID();
    const res = await s.cell("/skills/find", { eventId, agentId: novaId, query: "press release" });
    expect(res.body).toEqual({
      ok: false,
      code: "not_in_turn",
      sentence: SKILL_FIND_REFUSAL_SENTENCES.not_in_turn,
    });
    const audits = await q(
      "select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
      [eventId],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({ tool: TOOL, reason: "not_in_turn" });
    expect(await toolCalls(eventId)).toEqual([]);
  });

  it("a turn not offered the tool (Ana's DM with the team bot Scout) answers not_offered, recorded as denied", async () => {
    const ev = await s.turnOf(s.sam, s.samDm, s.scoutId);
    expect(ev.turn.tools).not.toContain(TOOL);
    const answer = await find(ev, { query: "press release" });
    expect(answer).toEqual({
      ok: false,
      code: "not_offered",
      sentence: SKILL_FIND_REFUSAL_SENTENCES.not_offered,
    });
    expect(await toolCalls(ev.eventId as string)).toEqual([
      { decision: "denied", reason: "not_offered", status: null, target: null },
    ]);
  });

  it("a human who lost skill.use after the turn started gets not_offered, recorded as denied, and no card (IN-01)", async () => {
    const ev = await novaTurn();
    const setSkills = (enabled: boolean) =>
      ok(
        s.victor.request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: null,
          subject: { kind: "user", userId: anaId() },
          enabled,
        }) as Promise<Res>,
      );
    await setSkills(false);
    try {
      expect(await find(ev, { query: "press release" })).toEqual({
        ok: false,
        code: "not_offered",
        sentence: SKILL_FIND_REFUSAL_SENTENCES.not_offered,
      });
      expect(await toolCalls(ev.eventId as string)).toEqual([
        { decision: "denied", reason: "not_offered", status: null, target: null },
      ]);
      expect(await cardsOf(ev.eventId as string)).toEqual([]);
    } finally {
      await setSkills(true);
    }
  });

  it("organization B's turn is never reached from organization A's cell (not_in_turn)", async () => {
    // Leo's organization has its catalog synced; a made-up turn there is unknown here.
    expect(await idOf("press-release", s.orgB)).toBeTruthy();
    const res = await s.cell("/skills/find", { eventId: randomUUID(), agentId: novaId, query: "press" });
    expect(res.body).toMatchObject({ ok: false, code: "not_in_turn" });
  });
});

describe("before the organization's first sync", () => {
  it("answers no results and card none (organization B's rows are not organization A's)", async () => {
    expect(await idOf("press-release")).toBeUndefined();
    const ev = await novaTurn(novaDm);
    const answer = await okFind(ev, { query: "write a press release" });
    expect(answer).toEqual({ ok: true, results: [], card: "none", sentence: SKILL_FIND_SENTENCES.none });
    expect(await cardsOf(ev.eventId as string)).toEqual([]);
    expect(await toolCalls(ev.eventId as string)).toEqual([
      { decision: "allowed", reason: null, status: "ok", target: null },
    ]);
  });
});

describe("search and one card (D-24, D-25, D-32)", () => {
  beforeAll(async () => {
    await sync(s.orgA);
    expect(await idOf("press-release")).toBeTruthy();
  });

  it("Ana's turn: 'write a press release' finds press-release and posts one card of at most three items", async () => {
    await resetAna();
    const ev = await novaTurn();
    const answer = await okFind(ev, {
      query: "write a press release",
      reason: "You asked for a press release.",
    });
    expect(answer.results.length).toBeGreaterThan(0);
    expect(answer.results.length).toBeLessThanOrEqual(SKILL_FIND_LIMITS.results);
    expect(answer.results[0]).toMatchObject({
      name: "press-release",
      pack: { id: "communications-pr", title: catalog.pack("communications-pr")?.title },
    });
    expect(answer.card).toBe("posted");
    expect(answer.sentence).toBe(SKILL_FIND_SENTENCES.posted);

    const cards = await cardsOf(ev.eventId as string);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.askerId).toBe(anaId());
    expect(card.items.length).toBeGreaterThan(0);
    expect(card.items.length).toBeLessThanOrEqual(SKILL_FIND_LIMITS.cardItems);
    expect(card.items[0]).toMatchObject({ kind: "skill", skillId: await idOf("press-release") });
    expect(card.items.every((i) => i.reason === "You asked for a press release.")).toBe(true);
    // Every item is organization A's.
    for (const item of card.items) {
      if (item.kind !== "skill") continue;
      expect((await q("select organization_id from app.skills where id = $1", [item.skillId]))[0]).toEqual({
        organization_id: s.orgA,
      });
    }

    // T-07.45-18-05: one allowed, finished row; audits carry ids and codes, never the query or the reason.
    expect(await toolCalls(ev.eventId as string)).toEqual([
      { decision: "allowed", reason: null, status: "ok", target: null },
    ]);
    const audits = await q(
      "select action, metadata from app.audit_events where organization_id = $1 and metadata->>'eventId' = $2",
      [s.orgA, ev.eventId],
    );
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["bot.tool_call.completed"]));
    const completed = audits.find((a) => a.action === "bot.tool_call.completed");
    expect(completed?.metadata).toMatchObject({ tool: TOOL, results: answer.results.length, card: "posted" });
    const leaked = await q(
      "select count(*)::int as n from app.audit_events where metadata::text ilike '%press release%' or metadata::text ilike '%You asked for%'",
    );
    expect(leaked[0]?.n).toBe(0);
  });

  it("without a reason the items carry the fixed default line", async () => {
    await ageCards();
    const ev = await novaTurn();
    const answer = await okFind(ev, { query: "plan de marketing" });
    expect(answer.results[0]?.name).toBe("marketing-plan");
    expect(answer.card).toBe("posted");
    const [card] = await cardsOf(ev.eventId as string);
    expect(card?.items.every((i) => i.reason.length > 0)).toBe(true);
  });

  it("an ungrounded query answers no results and posts nothing", async () => {
    const ev = await novaTurn();
    const answer = await okFind(ev, { query: "zzzz qqqq" });
    expect(answer).toEqual({ ok: true, results: [], card: "none", sentence: SKILL_FIND_SENTENCES.none });
    expect(await cardsOf(ev.eventId as string)).toEqual([]);
  });

  it("a tainted owner turn is still allowed (the route decides; the find never taints)", async () => {
    await ageCards();
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const answer = await okFind(ev, { query: "board update for investors" });
    expect(answer.results[0]?.name).toBe("board-update");
    expect((await toolCalls(ev.eventId as string)).map((c) => c.decision)).toEqual(["allowed"]);
  });
});

describe("exclusions (D-24, D-26; T-07.45-18-03)", () => {
  const COMMS = ["press-release", "crisis-statement", "media-pitch", "internal-announcement"];
  let ids: Record<string, string> = {};
  let unlistableVersion = "";
  let ruleId = "";

  beforeAll(async () => {
    await resetAna();
    await ageCards();
    ids = Object.fromEntries(await Promise.all(COMMS.map(async (n) => [n, await idOf(n)] as const)));
    // Installed by Ana.
    await ok(s.sam.request("POST", `/api/v1/skills/${ids["press-release"]}/install`, {}) as Promise<Res>);
    // Required for everyone by Sam (admin).
    const rule = await s.victor.request("POST", `/api/v1/skills/${ids["crisis-statement"]}/rules`, {
      target: { kind: "org" },
      version: "stable",
    });
    expect([200, 201]).toContain(rule.status);
    ruleId = (rule.body as Json).id as string;
    // Put aside by Ana.
    await s.su.query(
      "insert into app.skill_suggestion_dismissals (organization_id, user_id, skill_id) values ($1, $2, $3)",
      [s.orgA, anaId(), ids["media-pitch"]],
    );
    // Not listable: its stable version is forced to an unreviewed outside-content import by someone else.
    unlistableVersion = (
      await q("select stable_version_id from app.skills where id = $1", [ids["internal-announcement"]])
    )[0]?.stable_version_id as string;
    await asImmutableBypass(
      "update app.skill_versions set origin = 'import', author_user_id = $2, outside_content = true where id = $1",
      [unlistableVersion, s.victorId],
    );
  });

  afterAll(async () => {
    if (unlistableVersion) {
      await asImmutableBypass(
        "update app.skill_versions set origin = 'catalog', author_user_id = null, outside_content = false where id = $1",
        [unlistableVersion],
      );
    }
    if (ruleId) await s.victor.request("DELETE", `/api/v1/skills/${ids["crisis-statement"]}/rules/${ruleId}`);
    await resetAna();
  });

  it("an installed, a required, a dismissed and an unlistable skill never appear in results or on the card", async () => {
    const ev = await novaTurn();
    const answer = await okFind(ev, {
      query: "press release crisis statement media pitch internal announcement",
    });
    const names = answer.results.map((r) => r.name);
    for (const n of COMMS) expect(names, n).not.toContain(n);
    const cards = await cardsOf(ev.eventId as string);
    const onCard = cards.flatMap((c) => c.items.flatMap((i) => (i.kind === "skill" ? [i.skillId] : [])));
    for (const n of COMMS) expect(onCard, n).not.toContain(ids[n]);
  });

  it("a dismissed pack is never a pack item, but its skills still can be found", async () => {
    await ageCards();
    await s.su.query(
      "insert into app.skill_suggestion_dismissals (organization_id, user_id, pack_key) values ($1, $2, 'communications-pr')",
      [s.orgA, anaId()],
    );
    const ev = await novaTurn();
    const answer = await okFind(ev, { query: "speech writing", roleHint: "I am the press officer" });
    expect(answer.results.map((r) => r.name)).toContain("speech-writing");
    const cards = await cardsOf(ev.eventId as string);
    const packs = cards.flatMap((c) => c.items.flatMap((i) => (i.kind === "pack" ? [i.packId] : [])));
    expect(packs).not.toContain("communications-pr");
  });
});

describe("the role hint path (D-28)", () => {
  beforeAll(async () => {
    await resetAna();
    await ageCards();
  });

  it("'I am the CFO': Finance & accounting (and at most one more pack) plus Everyday work", async () => {
    const ev = await novaTurn();
    const answer = await okFind(ev, { query: "what I do at work", roleHint: "I am the CFO" });
    expect(answer.card).toBe("posted");
    const [card] = await cardsOf(ev.eventId as string);
    const packs = card!.items.flatMap((i) => (i.kind === "pack" ? [i.packId] : []));
    expect(packs[0]).toBe("finance-accounting");
    expect(packs).toContain("everyday-work");
    expect(packs.at(-1)).toBe("everyday-work");
    expect(packs.filter((p) => p !== "everyday-work").length).toBeLessThanOrEqual(2);
    expect(card!.items.every((i) => i.kind === "pack")).toBe(true);
  });

  it("Everyday work is left out once she has all of it, and when she dismissed it", async () => {
    await ageCards();
    await ok(s.sam.request("POST", "/api/v1/skills/packs/everyday-work/install") as Promise<Res>);
    const had = await novaTurn();
    await okFind(had, { query: "my job", roleHint: "I am the CFO" });
    const [first] = await cardsOf(had.eventId as string);
    expect(first!.items.map((i) => (i.kind === "pack" ? i.packId : i.skillId))).not.toContain(
      "everyday-work",
    );
    expect(first!.items.map((i) => (i.kind === "pack" ? i.packId : ""))).toContain("finance-accounting");

    await resetAna();
    await ageCards();
    await s.su.query(
      "insert into app.skill_suggestion_dismissals (organization_id, user_id, pack_key) values ($1, $2, 'everyday-work')",
      [s.orgA, anaId()],
    );
    const dismissed = await novaTurn();
    await okFind(dismissed, { query: "my job", roleHint: "I am the CFO" });
    const [second] = await cardsOf(dismissed.eventId as string);
    expect(second!.items.map((i) => (i.kind === "pack" ? i.packId : ""))).not.toContain("everyday-work");
    await resetAna();
  });
});

describe("once per need in a conversation (D-27)", () => {
  it("a second call for the same need does not repeat an item still undecided on the earlier card", async () => {
    await resetAna();
    await ageCards();
    const chat = await newChat();
    const first = await novaTurn(chat);
    const a = await okFind(first, { query: "write a press release" });
    expect(a.card).toBe("posted");
    const [earlier] = await cardsOf(first.eventId as string);
    await ageCards();
    const second = await novaTurn(chat);
    const b = await okFind(second, { query: "write a press release" });
    expect(b.results.length).toBeGreaterThan(0);
    const later = await cardsOf(second.eventId as string);
    const repeated = later.flatMap(itemKeys).filter((k) => itemKeys(earlier!).includes(k));
    expect(repeated).toEqual([]);

    // Once she decides an item on the earlier card, it is no longer "undecided" (and, installed, no longer a candidate).
    expect(b.card === "posted" || b.card === "none").toBe(true);
  });
});

describe("limits (D-24; T-07.45-18-02)", () => {
  beforeAll(async () => {
    await resetAna();
    await ageCards();
  });

  it(`the ${SKILL_FIND_LIMITS.perTurn + 1}th call in a turn answers find_turn_limit; the second card in a turn is not posted`, async () => {
    const ev = await novaTurn();
    const one = await okFind(ev, { query: "write a press release" });
    expect(one.card).toBe("posted");
    const two = await okFind(ev, { query: "board update for investors" });
    expect(two.results.length).toBeGreaterThan(0);
    expect(two).toMatchObject({ card: "limit", sentence: SKILL_FIND_SENTENCES.limit });
    await okFind(ev, { query: "marketing plan" });
    const four = await find(ev, { query: "job description" });
    expect(four).toEqual({
      ok: false,
      code: "find_turn_limit",
      sentence: SKILL_FIND_REFUSAL_SENTENCES.find_turn_limit,
    });
    expect(await cardsOf(ev.eventId as string)).toHaveLength(1);
    expect((await toolCalls(ev.eventId as string)).map((c) => `${c.decision}:${c.reason}`)).toEqual([
      "allowed:null",
      "allowed:null",
      "allowed:null",
      "denied:find_turn_limit",
    ]);
  });

  it(`the ${SKILL_FIND_LIMITS.cardsPerDay + 1}th card in 24 hours is not posted, while the results still return`, async () => {
    await ageCards();
    const seed = await novaTurn();
    const [row] = await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: anaId() }, (tx) =>
      tx
        .select()
        .from(agentTurns)
        .where(eq(agentTurns.eventId, seed.eventId as string)),
    );
    const turn = row as AgentTurnRow;
    const skillId = await idOf("budget-variance");
    for (let i = 0; i < SKILL_FIND_LIMITS.cardsPerDay; i++) {
      expect(
        await postSkillSuggestionCard(s.stack.built.core, s.orgA, turn, {
          query: `seed ${i}`,
          items: [{ kind: "skill", skillId, reason: "Seed." }],
        }),
      ).toBe(true);
    }
    const ev = await novaTurn();
    const answer = await okFind(ev, { query: "write a press release" });
    expect(answer.results[0]?.name).toBe("press-release");
    expect(answer).toMatchObject({ card: "limit", sentence: SKILL_FIND_SENTENCES.limit });
    expect(await cardsOf(ev.eventId as string)).toEqual([]);
    await ageCards();
  });
});
