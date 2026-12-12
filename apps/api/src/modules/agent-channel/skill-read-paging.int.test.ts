import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  SKILL_LIMITS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
  STORE_SKILL_LIMITS,
  TURN_SKILLS_LISTED_MAX,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { type SeededSkill, seedMembership, seedSkill, seedUnit, skillMd } from "../../testing-skills";
import { systemSkills } from "../skills";

/**
 * 07.27-29 Task 2 (SKL-05; D-31, D-48, D-49): what a turn lists and how much it reads. The listing puts the required
 * skills first, then the installs the turn's subject used most recently, then the rest by name, at most
 * `TURN_SKILLS_LISTED_MAX` (the listed system skill takes one place) with the rest counted in `moreInstalled`. A store
 * file is read in `STORE_SKILL_LIMITS.readBytes` pages that never split a character; every store read (each page
 * included) counts against `SKILL_LIMITS.readsPerTurn`, while system reads stay uncapped.
 *
 * Cast (07.27-10's, on `startSandboxStack`): Ana = `s.sam` (Sales, owner of the personal agent Nova), Mia = `s.alex`,
 * Sam = `s.victor` (admin; authors the company's and Sales' required skills). Scout is the organization's team bot.
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
let salesId: string;

const TOOL = BUILTIN_TOOLS.skillRead;
const PAGE = STORE_SKILL_LIMITS.readBytes;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

async function turnIn(who: TestClient, conversationId: string, agentId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(who, conversationId, agentId, { body: `which skill? ${randomUUID().slice(0, 6)}` });
}
const novaTurn = () => turnIn(s.sam, chatId, novaId);
const read = (ev: Json, name: string, extra: Json = {}) =>
  s.cell("/skills/read", { eventId: ev.eventId, name, ...extra });
const namesOf = (ev: Json) => (ev.turn.skills as Json[]).map((x) => x.name as string);

/** A personal skill of Ana's, installed by her (a user install, never mandatory). */
const seedForAna = (name: string, extra: Partial<Parameters<typeof seedSkill>[1]> = {}) =>
  seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "personal",
    name,
    ...extra,
    install: { subject: "user", subjectId: s.samId, mandatory: false },
  });

/** One `skill_uses` row at a fixed time (a direct write: the ledger the listing reads). */
async function useAt(
  skill: SeededSkill,
  at: string,
  who: { userId: string | null; agentId: string | null },
): Promise<void> {
  await s.su.query(
    `insert into app.skill_uses (organization_id, skill_id, version_id, surface, user_id, agent_id, at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [s.orgA, skill.skillId, skill.versionId, who.agentId ? "bot" : "ai_chat", who.userId, who.agentId, at],
  );
}

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Skills, please" }) as Promise<Res>,
    )
  ).chat.id as string;
  salesId = await seedUnit(s.su, { org: s.orgA, name: "Sales" });
  await seedMembership(s.su, { org: s.orgA, unitId: salesId, userId: s.samId });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("listing order (D-31)", () => {
  it("listing order: required first, then most recently used installs, then the 'N more installed' count", async () => {
    // Two required skills whose names sort last: required comes first whatever the name.
    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.victorId,
      scope: "org",
      name: "zz-company-rule",
      install: { subject: "org", subjectId: null, mandatory: true },
    });
    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.victorId,
      scope: "unit",
      unitId: salesId,
      name: "zz-sales-rule",
      install: { subject: "unit", subjectId: salesId, mandatory: true },
    });
    const installed = new Map<string, SeededSkill>();
    for (let i = 0; i < 35; i++) {
      const name = `ord-${String(i).padStart(2, "0")}`;
      installed.set(name, await seedForAna(name));
    }
    // Ana's own uses (any surface): ord-10 most recently, then ord-30, then ord-20.
    await useAt(installed.get("ord-20")!, "2026-12-01T10:00:00Z", { userId: s.samId, agentId: null });
    await useAt(installed.get("ord-30")!, "2026-12-02T10:00:00Z", { userId: s.samId, agentId: novaId });
    await useAt(installed.get("ord-10")!, "2026-12-03T10:00:00Z", { userId: s.samId, agentId: null });
    // An older use of ord-10 does not move it; Mia's later use of ord-34 is not Ana's, so it stays in name order.
    await useAt(installed.get("ord-10")!, "2026-11-01T10:00:00Z", { userId: s.samId, agentId: null });
    await useAt(installed.get("ord-34")!, "2026-12-05T10:00:00Z", { userId: s.alexId, agentId: null });

    const ev = await novaTurn();
    const system = (await systemSkills()).listed().map((x) => x.name);
    const rest = [...installed.keys()].filter((n) => !["ord-10", "ord-20", "ord-30"].includes(n)).sort();
    const expected = [...system, "zz-company-rule", "zz-sales-rule", "ord-10", "ord-30", "ord-20", ...rest];
    expect(namesOf(ev)).toEqual(expected.slice(0, TURN_SKILLS_LISTED_MAX));
    expect((ev.turn.skills as Json[]).slice(system.length, system.length + 2)).toEqual([
      expect.objectContaining({ name: "zz-company-rule", required: true }),
      expect.objectContaining({ name: "zz-sales-rule", required: true }),
    ]);
    // 1 system + 2 required + 35 installed = 38: 30 listed, 8 counted.
    expect(ev.turn.moreInstalled).toBe(expected.length - TURN_SKILLS_LISTED_MAX);
    expect(ev.turn.moreInstalled).toBe(8);
    // ord-34 did not fit, and is still readable by name.
    expect(namesOf(ev)).not.toContain("ord-34");
    expect((await read(ev, "ord-34")).body).toMatchObject({ ok: true, name: "ord-34" });
  });

  it("a team bot's installs follow the bot's own uses, never a person's", async () => {
    const bot = new Map<string, SeededSkill>();
    for (const name of ["bot-a", "bot-b", "bot-c"]) {
      bot.set(
        name,
        await seedSkill(s.su, {
          org: s.orgA,
          ownerUserId: s.victorId,
          scope: "org",
          name,
          install: { subject: "agent", subjectId: s.scoutId, mandatory: false },
        }),
      );
    }
    await useAt(bot.get("bot-c")!, "2026-12-02T10:00:00Z", { userId: s.samId, agentId: s.scoutId });
    // Ana's own later use of bot-b (an AI chat) is hers, not Scout's.
    await useAt(bot.get("bot-b")!, "2026-12-04T10:00:00Z", { userId: s.samId, agentId: null });

    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    expect(namesOf(ev).filter((n) => n.startsWith("bot-"))).toEqual(["bot-c", "bot-a", "bot-b"]);
    expect(namesOf(ev).indexOf("zz-company-rule")).toBeLessThan(namesOf(ev).indexOf("bot-c"));
  });
});

/**
 * 204,800 bytes of text whose first three page edges each fall inside a 3-byte "€": a page backs off to the character's
 * start (`nextOffset` one or two bytes short of the edge), and a read at the bare edge starts at the next whole character.
 */
const BIG_BYTES = 204_800;
const EURO = Buffer.from("€", "utf8");
const EURO_AT = [PAGE - 1, 2 * PAGE - 2, 3 * PAGE - 3];
function bigFile(): string {
  const buf = Buffer.alloc(BIG_BYTES, "a");
  for (let i = 0; i < BIG_BYTES; i += 80) buf[i] = 0x0a;
  for (const at of EURO_AT) EURO.copy(buf, at);
  const text = buf.toString("utf8");
  expect(Buffer.byteLength(text)).toBe(BIG_BYTES);
  return text;
}

describe("paging (D-49)", () => {
  let big: string;

  beforeAll(async () => {
    big = bigFile();
    await seedForAna("big-reference", {
      files: [
        {
          path: "SKILL.md",
          text: skillMd({ name: "big-reference", description: "A long reference.", body: "# Big\n" }),
        },
        { path: "references/big.md", text: big },
      ],
    });
    await seedForAna("small-notes", { body: "# Small notes\n" });
  });

  it("offset pages a 200 KiB file at 64 KiB with nextOffset", async () => {
    const ev = await novaTurn();
    // Following nextOffset: four pages that never split a character, and their concatenation is the file.
    const pages: Json[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const body: Json = await ok(read(ev, "big-reference", { file: "references/big.md", offset }));
      expect(body.ok).toBe(true);
      pages.push(body);
      offset = body.nextOffset as number | undefined;
    }
    expect(pages.map((p) => p.nextOffset)).toEqual([...EURO_AT, undefined]);
    for (const p of pages) {
      expect(Buffer.byteLength(p.text as string)).toBeLessThanOrEqual(PAGE);
      expect(p.text as string).not.toContain("�");
    }
    expect(pages.map((p) => p.text as string).join("")).toBe(big);

    // At the bare 64 KiB edges: whole characters only (an edge inside "€" starts after it), nextOffset on all but the
    // last.
    const bare: Json[] = [];
    for (const at of [0, PAGE, 2 * PAGE, 3 * PAGE]) {
      bare.push(await ok(read(ev, "big-reference", { file: "references/big.md", offset: at })));
    }
    const bytes = Buffer.from(big, "utf8");
    const starts = [0, PAGE + 2, 2 * PAGE + 1, 3 * PAGE];
    bare.forEach((p, i) => {
      const text = p.text as string;
      expect(text).not.toContain("�");
      const from = starts[i]!;
      expect(bytes.subarray(from, from + Buffer.byteLength(text)).toString("utf8")).toBe(text);
      if (i < 3) expect(p.nextOffset).toBe(from + Buffer.byteLength(text));
      else expect(p.nextOffset).toBeUndefined();
    });
    expect(bare[3]!.text).toBe(bytes.subarray(3 * PAGE).toString("utf8"));
  });

  it(`the ${SKILL_LIMITS.readsPerTurn + 1}th store read in a turn answers skill_turn_limit; system reads stay uncapped`, async () => {
    const ev = await novaTurn();
    // Ten store reads: four pages of one file and six SKILL.md reads (every page counts).
    let offset: number | undefined = 0;
    let pages = 0;
    while (offset !== undefined) {
      const body: Json = await ok(read(ev, "big-reference", { file: "references/big.md", offset }));
      offset = body.nextOffset as number | undefined;
      pages++;
    }
    expect(pages).toBe(4);
    for (let i = pages; i < SKILL_LIMITS.readsPerTurn; i++) {
      expect((await read(ev, i % 2 === 0 ? "small-notes" : "big-reference")).body?.ok).toBe(true);
    }
    expect((await read(ev, "small-notes")).body).toEqual(refusalOf("skill_turn_limit"));
    // At the cap an unknown name answers the cap too (decided first, so it tells nothing about the name).
    expect((await read(ev, "no-such-skill")).body).toEqual(refusalOf("skill_turn_limit"));
    // The system skill still answers.
    expect((await read(ev, "about-ocw")).body).toMatchObject({ ok: true, name: "about-ocw" });

    const ledger = await q(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at, id",
      [ev.eventId, TOOL],
    );
    expect(ledger.filter((c) => c.decision === "allowed")).toHaveLength(SKILL_LIMITS.readsPerTurn + 1);
    expect(ledger.filter((c) => c.decision === "denied")).toEqual([
      { decision: "denied", reason: "skill_turn_limit" },
      { decision: "denied", reason: "skill_turn_limit" },
    ]);

    // Another turn: twelve about-ocw reads all answer.
    const other = await novaTurn();
    for (let i = 0; i < 12; i++) {
      expect((await read(other, "about-ocw")).body, `system read ${i + 1}`).toMatchObject({ ok: true });
    }
    // Reads never use the turn's budget of 8.
    expect(
      (await q("select tool_calls from app.agent_turns where event_id = $1", [other.eventId]))[0]!.tool_calls,
    ).toBe(0);
  });
});
