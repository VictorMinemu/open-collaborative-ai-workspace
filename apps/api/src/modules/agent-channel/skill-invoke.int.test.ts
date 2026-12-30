import { randomUUID } from "node:crypto";
import { PERSONAL_WORK_TOOL_NAMES, rewriteDeliveredSkillMd, TURN_PLATFORM_RESERVE } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import {
  type CanarySkills,
  canaryTokenOf,
  type SeededSkill,
  seedCanarySkills,
  seedMembership,
  seedSkill,
  seedUnit,
} from "../../testing-skills";
import { parseSkillInvocation } from "../ai-chat";
import { PLATFORM_RESERVE_TOOLS } from "../bot-capabilities";
import { systemSkills } from "../skills";

/**
 * 07.27-30 Task 1 (SKL-07, SKL-05; D-21, D-25, D-31, D-33, D-48, D-55; UI-SPEC R16, R17): `/` and `/name` in bot
 * conversations. `GET /conversations/:id/skills` answers the skills the `/` menu offers there (audience-filtered); a
 * person's `/name` message runs the bot's turn with one `invoked_skill` block (the delivered `SKILL.md`), records one use,
 * narrows (never widens) the turn's tools by the skill's `ocw_*` `allowed-tools`, starts the turn tainted when the text
 * is not the asker's own, and stores how it went on the message (`used`, `refused`, `unknown`) as server data each REST
 * viewer reads through their own lens. Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard, member of Sales, owner of the personal agent Nova), Mia =
 * `s.alex` (standard, not in Sales), Sam = `s.victor` (admin; authors the company's `brand-voice`), Leo = `s.eve`
 * (organization B). Scout is organization A's team bot, with `canary-team` installed on it. Seeds: `seedCanarySkills`
 * (Ana's), plus Ana's `narrow-memory` (`allowed-tools: ocw_memory_read, Bash`), `runtime-only` (`Bash Read`),
 * `board-only` (`ocw_board_card`, a tool no agent chat offers) and `web-notes` (flagged outside content). A personal agent
 * lives only in its owner's chats (D-01), so the shared-conversation case runs on Scout in a private channel with Ana
 * and Mia (07.27-10's precedent).
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
let salesId: string;
let canary: CanarySkills;
let brandVoice: SeededSkill;
let flagged: SeededSkill;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

const skillMdWith = (name: string, allowedTools: string, token: string) =>
  [
    "---",
    `name: ${name}`,
    `description: ${name} for the allowed-tools tests.`,
    `allowed-tools: ${allowedTools}`,
    "---",
    "",
    `# ${name}`,
    "",
    `Token: ${token}`,
    "",
  ].join("\n");

/** `who` posts `body` in `conversationId`; answers the message and `agentId`'s delivered turn (null when none). */
async function send(
  who: TestClient,
  conversationId: string,
  body: string,
  agentId = novaId,
): Promise<{ message: Json; ev: Json | null }> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const message = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }) as Promise<Res>,
  );
  const [row] = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${s.orgA}`, message.id, agentId],
  );
  return { message, ev: (row?.payload as Json | undefined) ?? null };
}

const storedOf = async (messageId: string) =>
  (await q("select body, invoked_skill from app.messages where id = $1", [messageId]))[0]!;
const usesOf = async (skillId: string) =>
  q("select * from app.skill_uses where skill_id = $1 order by at, id", [skillId]);
const ledgerOf = async (eventId: string) =>
  (await q("select tools, tainted from app.agent_turns where event_id = $1", [eventId]))[0]!;
const updatedFrames = async (conversationId: string, messageId: string) =>
  (
    await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'message.updated' and payload->'message'->>'id' = $2",
      [`conv:${conversationId}`, messageId],
    )
  ).map((r) => r.payload as Json);
const restViewOf = async (who: TestClient, conversationId: string, messageId: string) => {
  const page = await ok(
    who.request("GET", `/api/v1/conversations/${conversationId}/messages`) as Promise<Res>,
  );
  return (page.messages as Json[]).find((m) => m.id === messageId);
};
const menuOf = (who: TestClient, conversationId: string) =>
  who.request("GET", `/api/v1/conversations/${conversationId}/skills`) as Promise<Res>;

let room: string;
let scoutHandle: string;

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "Let's use my skills",
      }) as Promise<Res>,
    )
  ).chat.id as string;

  salesId = await seedUnit(s.su, { org: s.orgA, name: "Sales" });
  await seedMembership(s.su, { org: s.orgA, unitId: salesId, userId: s.samId });
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.samId, sales: salesId });
  brandVoice = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.victorId,
    scope: "org",
    name: "brand-voice",
    body: "# Brand voice (company)\n",
    install: { subject: "org", subjectId: null, mandatory: true },
  });
  const anas = (name: string, allowedTools: string) =>
    seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "personal",
      name,
      description: `${name} for the allowed-tools tests.`,
      files: [{ path: "SKILL.md", text: skillMdWith(name, allowedTools, canaryTokenOf(name)) }],
      install: { subject: "user", subjectId: s.samId, mandatory: false },
    });
  await anas("narrow-memory", "ocw_memory_read, Bash");
  await anas("runtime-only", "Bash Read");
  await anas("board-only", "ocw_board_card");
  flagged = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "personal",
    name: "web-notes",
    outsideContent: true,
    install: { subject: "user", subjectId: s.samId, mandatory: false },
  });
  // Scout carries the Sales skill (an install on the bot): usable in Ana's DM, never where Mia reads.
  await s.su.query(
    `insert into app.skill_installs
       (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
     values ($1, $2, 'agent', $3, 'stable', null, false, $4)`,
    [s.orgA, canary.team.skillId, s.scoutId, s.victorId],
  );

  room = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", {
        name: `deal-${randomUUID().slice(0, 4)}`,
        visibility: "private",
      }) as Promise<Res>,
    )
  ).id as string;
  for (const [kind, id] of [
    ["user", s.samId],
    ["user", s.alexId],
    ["agent", s.scoutId],
  ] as const) {
    await ok(s.victor.request("POST", `/api/v1/channels/${room}/members`, { kind, id }) as Promise<Res>);
  }
  scoutHandle = (await q("select username from app.agents where id = $1", [s.scoutId]))[0]!
    .username as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: / and /name in bot conversations (D-21, D-25, D-31, D-55)", () => {
  it("GET /conversations/:id/skills answers the audience-filtered effective skills for the viewer", async () => {
    const menu = (await ok(menuOf(s.sam, chatId))).skills as Json[];
    const system = (await systemSkills()).listed();
    const names = menu.map((o) => o.name);
    // Required first (by name while nothing was used), then the rest by name; the built-in skills among them.
    expect(menu.filter((o) => o.required).map((o) => o.name)).toEqual([
      "brand-voice",
      "canary-company",
      "canary-team",
    ]);
    expect(names.slice(0, 3)).toEqual(["brand-voice", "canary-company", "canary-team"]);
    expect(names.slice(3)).toEqual([...names.slice(3)].sort());
    for (const sys of system) expect(names).toContain(sys.name);
    expect(menu.find((o) => o.name === "canary-personal")).toEqual({
      name: "canary-personal",
      title: "canary-personal",
      description: "Canary personal skill for audience tests.",
      version: "1.0.0",
      required: false,
      scope: "personal",
      lastUsedAt: null,
    });
    expect(menu.find((o) => o.name === "canary-team")).toMatchObject({ scope: "team", required: true });
    expect(menu.find((o) => o.name === "canary-company")).toMatchObject({ scope: "company", required: true });
    expect(menu.find((o) => o.name === system[0]!.name)).toMatchObject({
      scope: "builtin",
      required: false,
      lastUsedAt: null,
    });
    // Internal system skills are never offered.
    expect(names).not.toContain("onboarding");

    // Ana's DM with Scout: Scout's skills (its install, the company's), never Ana's personal ones.
    const dm = ((await ok(menuOf(s.sam, s.samDm))).skills as Json[]).map((o) => o.name);
    expect(dm).toEqual(expect.arrayContaining(["canary-team", "canary-company", "brand-voice"]));
    expect(dm).not.toContain("canary-personal");

    // A channel has no skill menu, even for a reader.
    expect((await ok(menuOf(s.sam, room))).skills).toEqual([]);
    expect((await ok(menuOf(s.alex, room))).skills).toEqual([]);

    // Mia and Leo cannot read Ana's agent chat: 404, existence hidden.
    for (const who of [s.alex, s.eve, s.victor]) {
      const res = await menuOf(who, chatId);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect((await menuOf(s.sam, randomUUID())).status).toBe(404);
  });

  it("Ana's '/canary-personal do X' in her agent chat runs the turn with an invoked_skill block carrying the rewritten SKILL.md (one read) and the message's invokedSkill state used", async () => {
    const before = (await usesOf(canary.personal.skillId)).length;
    const body = "/canary-personal do X";
    const { message, ev } = await send(s.sam, chatId, body);
    expect(ev).not.toBeNull();
    const stored = await q("select text from app.skill_files where version_id = $1 and path = 'SKILL.md'", [
      canary.personal.versionId,
    ]);
    expect(ev!.turn.invokedSkill).toEqual({
      name: "canary-personal",
      version: canary.personal.manifestSha256,
      text: rewriteDeliveredSkillMd(stored[0]!.text as string),
    });
    expect(ev!.turn.invokedSkill.text).toContain(canaryTokenOf("canary-personal"));
    // Her text is never rewritten: the turn and the row keep it as typed.
    expect(ev!.message.text).toBe(body);
    expect(ev!.turn.tainted).toBeUndefined();
    expect((await ledgerOf(ev!.eventId as string)).tainted).toBe(false);

    // One read recorded (ids only).
    const uses = await usesOf(canary.personal.skillId);
    expect(uses).toHaveLength(before + 1);
    expect(uses.at(-1)).toMatchObject({
      surface: "bot",
      user_id: s.samId,
      agent_id: novaId,
      conversation_id: chatId,
      version_id: canary.personal.versionId,
    });

    const raw = {
      skillId: canary.personal.skillId,
      name: "canary-personal",
      version: canary.personal.manifestSha256,
      state: "used",
    };
    const row = await storedOf(message.id as string);
    expect(row.body).toBe(body);
    expect(row.invoked_skill).toEqual(raw);

    // Realtime: one message.updated with the stored value only (no title, no readable).
    const frames = await updatedFrames(chatId, message.id as string);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.message.invokedSkill).toEqual(raw);
    expect(frames[0]!.message.body).toBe(body);

    // REST: Ana reads the skill, so she gets its title and the label of the version that ran (07.27-40: never the
    // manifest hash the row keeps, which the chip would show as 64 hex characters).
    const view = await restViewOf(s.sam, chatId, message.id as string);
    expect(view?.invokedSkill).toEqual({
      ...raw,
      version: "1.0.0",
      title: "canary-personal",
      readable: true,
    });
    expect(view?.body).toBe(body);

    // The menu now lists it as recently used, before the other optional skills.
    const menu = (await ok(menuOf(s.sam, chatId))).skills as Json[];
    const optional = menu.filter((o) => !o.required);
    expect(optional[0]).toMatchObject({ name: "canary-personal" });
    expect(optional[0]!.lastUsedAt).toEqual(expect.any(String));
  });

  it("allowed-tools with ocw_ tokens narrows the turn's tools and keeps the platform reserve; no ocw_ token means no narrowing; nothing is ever widened", async () => {
    expect(PLATFORM_RESERVE_TOOLS.size).toBe(TURN_PLATFORM_RESERVE);
    const plain = (await send(s.sam, chatId, `plain question ${randomUUID().slice(0, 6)}`)).ev!;
    expect(plain.turn.invokedSkill).toBeUndefined();
    // A skill invocation never inherits interactive-only tools, even with an unrestricted manifest.
    const interactive = new Set<string>([
      "ocw_mission_propose",
      "ocw_teammate",
      "ocw_computer",
      ...PERSONAL_WORK_TOOL_NAMES,
    ]);
    for (const tool of interactive) expect(plain.turn.tools).toContain(tool);
    const offered = (plain.turn.tools as string[]).filter((tool) => !interactive.has(tool));

    // ocw_memory_read (only if offered) plus every reserved platform tool; every other tool is gone.
    const narrow = (await send(s.sam, chatId, "/narrow-memory summarise")).ev!;
    // Starting research needs both web tools, which this skill does not name: it goes with them.
    expect(offered).toEqual(expect.arrayContaining(["ocw_web_search", "ocw_web_read", "ocw_research_start"]));
    const reserve = (t: string) => t !== "ocw_research_start" && PLATFORM_RESERVE_TOOLS.has(t);
    const expected = offered.filter((t) => t === "ocw_memory_read" || reserve(t));
    expect(narrow.turn.tools).toEqual(expected);
    expect(Object.keys(narrow.turn.toolFlags).sort()).toEqual([...expected].sort());
    expect(offered.length).toBeGreaterThan(expected.length);
    expect(offered.some((t) => !PLATFORM_RESERVE_TOOLS.has(t) && t !== "ocw_memory_read")).toBe(true);
    // The ledger the tool gate trusts holds the narrowed set too.
    expect((await ledgerOf(narrow.eventId as string)).tools).toEqual(expected);
    // The delivered SKILL.md never carries allowed-tools.
    expect(narrow.turn.invokedSkill.text).not.toMatch(/^allowed-tools:/mu);
    expect(narrow.turn.invokedSkill.text).toContain(canaryTokenOf("narrow-memory"));

    // A runtime-only list leaves the whole set eligible for a skill invocation.
    const runtime = (await send(s.sam, chatId, "/runtime-only go")).ev!;
    expect(runtime.turn.invokedSkill?.name).toBe("runtime-only");
    expect(runtime.turn.tools).toEqual(offered);
    expect((await ledgerOf(runtime.eventId as string)).tools).toEqual(offered);

    // A token for a tool the turn did not offer adds nothing: only the reserve stays.
    expect(offered).not.toContain("ocw_board_card");
    const board = (await send(s.sam, chatId, "/board-only move it")).ev!;
    expect(board.turn.tools).not.toContain("ocw_board_card");
    expect(board.turn.tools).toEqual(offered.filter(reserve));
  });

  it("the same command in a channel where Mia reads answers state refused and the turn runs without it", async () => {
    const before = (await usesOf(canary.team.skillId)).length;
    // In Ana's DM with Scout every reader may read canary-team: used.
    const dm = await send(s.sam, s.samDm, "/canary-team draft the offer", s.scoutId);
    expect(dm.ev!.turn.invokedSkill?.name).toBe("canary-team");
    expect((await storedOf(dm.message.id as string)).invoked_skill).toMatchObject({ state: "used" });

    // In the private channel Mia reads: refused, no block, no use.
    const body = `@${scoutHandle} /canary-team draft the offer`;
    const { message, ev } = await send(s.sam, room, body, s.scoutId);
    expect(ev).not.toBeNull();
    expect(ev!.turn.invokedSkill).toBeUndefined();
    expect(JSON.stringify(ev)).not.toContain(canaryTokenOf("canary-team"));
    const raw = { skillId: null, name: "canary-team", state: "refused" };
    expect((await storedOf(message.id as string)).invoked_skill).toEqual(raw);
    expect((await usesOf(canary.team.skillId)).length).toBe(before + 1);
    // The tools are not narrowed or changed by a refused invocation.
    const plain = (await send(s.sam, room, `@${scoutHandle} plain ${randomUUID().slice(0, 6)}`, s.scoutId))
      .ev!;
    expect(ev!.turn.tools).toEqual(plain.turn.tools);

    // Every viewer: readable false, never a title (there is no store id to resolve).
    for (const who of [s.alex, s.sam]) {
      const view = await restViewOf(who, room, message.id as string);
      expect(view?.invokedSkill).toEqual({ ...raw, readable: false });
    }
  });

  it("an unknown name is state unknown; commands and text that does not start with /name are never invocations", async () => {
    const unknown = await send(s.sam, chatId, "/no-such-skill hi");
    expect(unknown.ev!.turn.invokedSkill).toBeUndefined();
    expect((await storedOf(unknown.message.id as string)).invoked_skill).toEqual({
      skillId: null,
      name: "no-such-skill",
      state: "unknown",
    });
    expect((await restViewOf(s.sam, chatId, unknown.message.id as string))?.invokedSkill).toEqual({
      skillId: null,
      name: "no-such-skill",
      state: "unknown",
      readable: false,
    });

    for (const body of ["see /canary-personal", "/canary-personal, please"]) {
      const sent = await send(s.sam, chatId, body);
      expect(sent.ev!.turn.invokedSkill).toBeUndefined();
      expect((await storedOf(sent.message.id as string)).invoked_skill).toBeNull();
      expect(await updatedFrames(chatId, sent.message.id as string)).toEqual([]);
      expect((await restViewOf(s.sam, chatId, sent.message.id as string))?.invokedSkill).toBeUndefined();
    }

    // The one parser (bots and AI chats): commands are never skills, any case; mentions may lead.
    for (const body of ["/compact", " /Compact ", "/Profile", "/perfil now", "/importar", "/IMPORT x"]) {
      expect(parseSkillInvocation(body), body).toBeNull();
    }
    for (const body of [
      "see /canary-personal",
      "/canary-personal,",
      "/Canary-personal",
      "canary-personal",
      "",
    ]) {
      expect(parseSkillInvocation(body), body).toBeNull();
    }
    expect(parseSkillInvocation("@Nova /canary-personal do X")).toEqual({
      name: "canary-personal",
      rest: "do X",
    });
    expect(parseSkillInvocation("  @nova @scout.bot  /canary-team")).toEqual({
      name: "canary-team",
      rest: "",
    });
    expect(parseSkillInvocation("/canary-personal\nline two")).toEqual({
      name: "canary-personal",
      rest: "line two",
    });
  });

  it("invoking a skill someone else authored, or a flagged one, starts the turn tainted; a built-in skill is used without a store id and untainted", async () => {
    const company = (await send(s.sam, chatId, "/brand-voice rewrite this")).ev!;
    expect(company.turn.invokedSkill?.name).toBe("brand-voice");
    expect(company.turn.tainted).toBe(true);
    expect((await ledgerOf(company.eventId as string)).tainted).toBe(true);
    expect(await usesOf(brandVoice.skillId)).toHaveLength(1);

    const outside = (await send(s.sam, chatId, "/web-notes use them")).ev!;
    expect(outside.turn.invokedSkill?.name).toBe("web-notes");
    expect(outside.turn.tainted).toBe(true);
    expect((await ledgerOf(outside.eventId as string)).tainted).toBe(true);
    expect(await usesOf(flagged.skillId)).toHaveLength(1);

    const sys = (await systemSkills()).listed()[0]!;
    const builtin = await send(s.sam, chatId, `/${sys.name} what can you do`);
    expect(builtin.ev!.turn.invokedSkill).toMatchObject({ name: sys.name, version: sys.version });
    expect(builtin.ev!.turn.tainted).toBeUndefined();
    expect((await ledgerOf(builtin.ev!.eventId as string)).tainted).toBe(false);
    expect((await storedOf(builtin.message.id as string)).invoked_skill).toEqual({
      skillId: null,
      name: sys.name,
      version: sys.version,
      state: "used",
    });
    expect((await restViewOf(s.sam, chatId, builtin.message.id as string))?.invokedSkill).toMatchObject({
      state: "used",
      readable: false,
    });
  });
});
