import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  rewriteDeliveredSkillMd,
  SKILL_LIMITS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
  STORE_SKILL_LIMITS,
  TURN_SKILLS_LISTED_MAX,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { seedMembership, seedSkill, seedUnit } from "../../testing-skills";
import { systemSkills } from "../skills";

/**
 * 07.27-10 Task 3 (SKL-05; D-21, D-22, D-33, D-48, D-54): the saved skill reaches the bot's next turn. A turn lists the
 * listed system skills, then the subject's effective store skills every reader of the conversation may read (a personal
 * agent's are its owner's, a team bot's its own; mandatory ones `required`, at most 30, the rest counted), and the
 * widened `ocw_skill_read` reads a store skill's file: the delivered `SKILL.md` (frontmatter rewritten), `version` = the
 * manifest hash, paged text, `untrusted` per call (tainting the turn), one `skill_uses` row per read, the 07.26 cap.
 * Real PostgreSQL, Redis and pg-boss; Ana's skill is saved through the real draft and Save.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member of Sales, owner of the personal agent Nova, set `ready`),
 * Mia = `s.alex` (standard member, not in Sales; she authors `mia-notes`, shared with Ana and installed by her), Sam =
 * `s.victor` (admin; authors the organization's and Sales' mandatory skills), Leo = `s.eve` (organization B, his own
 * personal agent Lex and cell token). Scout is organization A's team bot. A personal agent lives only in its owner's
 * chats (D-01), so the shared-conversation case runs on Scout in a private channel with Ana and Mia, and on Nova's turn
 * moved into that channel (the read decides by the turn's conversation).
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
let salesId: string;
let tokenB: string;
let brandVoice: { skillId: string; versionId: string; manifestSha256: string };

const TOOL = BUILTIN_TOOLS.skillRead;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

const DESCRIPTION = "How we write to suppliers: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief. Name the order number.\n";

/** A delivered turn of `agentId` for `who`'s message in `conversationId` (the daily budget cleared first). */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body?: string,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(who, conversationId, agentId, { body: body ?? `which skill? ${randomUUID().slice(0, 6)}` });
}
const novaTurn = () => turnIn(s.sam, chatId, novaId);

const read = (ev: Json, name: string, extra: Json = {}, token?: string) =>
  s.cell("/skills/read", { eventId: ev.eventId, name, ...extra }, ...(token ? [token] : []));

const toolCalls = async (eventId: string) =>
  q(
    "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at, id",
    [eventId, TOOL],
  );
const tainted = async (eventId: string) =>
  (await q("select tainted from app.agent_turns where event_id = $1", [eventId]))[0]!.tainted as boolean;
const usesOf = async (skillId: string) =>
  q("select * from app.skill_uses where skill_id = $1 order by at, id", [skillId]);
const storedSkillMd = async (versionId: string) =>
  (await q("select text from app.skill_files where version_id = $1 and path = 'SKILL.md'", [versionId]))[0]!
    .text as string;
const versionOf = async (skillId: string) =>
  (
    await q(
      "select v.id, v.manifest_sha256 from app.skills k join app.skill_versions v on v.id = k.stable_version_id where k.id = $1",
      [skillId],
    )
  )[0]!;

/** Nova drafts `name` for Ana on `ev` (a fresh turn by default) and Ana saves it; answers the new skill's id. */
async function saveThroughCard(name: string, ev?: Json): Promise<string> {
  const turn = ev ?? (await novaTurn());
  const res = await s.cell("/skills/draft", {
    eventId: turn.eventId,
    name,
    description: DESCRIPTION,
    body: BODY,
  });
  expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, state: "pending" });
  const messageId = (res.body as { messageId: string }).messageId;
  const card = await ok(s.sam.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>);
  await ok(
    s.sam.request("POST", `/api/v1/cards/${messageId}/decision`, {
      outcome: "approved",
      actionHash: card.approval.actionHash,
    }) as Promise<Res>,
  );
  const [skill] = await q("select id from app.skills where owner_user_id = $1 and name = $2", [
    s.samId,
    name,
  ]);
  expect(skill, name).toBeDefined();
  return skill!.id as string;
}

/** A personal skill of `owner` installed by Ana (a user install, never mandatory). */
const seedInstalledForAna = (
  owner: string,
  name: string,
  extra: Partial<Parameters<typeof seedSkill>[1]> = {},
) =>
  seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: owner,
    scope: "personal",
    name,
    ...extra,
    install: { subject: "user", subjectId: s.samId, mandatory: false },
  });

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "Let's keep our supplier rules",
      }) as Promise<Res>,
    )
  ).chat.id as string;

  salesId = await seedUnit(s.su, { org: s.orgA, name: "Sales" });
  await seedMembership(s.su, { org: s.orgA, unitId: salesId, userId: s.samId });
  brandVoice = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.victorId,
    scope: "org",
    name: "brand-voice",
    body: "# Brand voice (company)\n",
    install: { subject: "org", subjectId: null, mandatory: true },
  });
  await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.victorId,
    scope: "unit",
    unitId: salesId,
    name: "sales-playbook",
    install: { subject: "unit", subjectId: salesId, mandatory: true },
  });
  await saveThroughCard("supplier-emails");

  tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [s.orgB, sha256Hex(tokenB)],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: Nova's next turn lists and reads Ana's saved skill (D-21, D-22)", () => {
  it("Ana's next turn with Nova lists the saved skill in available_skills", async () => {
    const ev = await novaTurn();
    expect(ev.turn.tools).toContain(TOOL);
    const system = (await systemSkills()).listed();
    const skills = ev.turn.skills as Json[];
    expect(skills.map((x) => x.name)).toEqual([
      ...system.map((x) => x.name),
      "brand-voice",
      "sales-playbook",
      "supplier-emails",
    ]);
    expect(skills[0]).toEqual({ name: "about-ocw", description: system[0]!.description });
    expect(skills.find((x) => x.name === "brand-voice")).toEqual({
      name: "brand-voice",
      description: "Seeded skill brand-voice.",
      required: true,
    });
    expect(skills.find((x) => x.name === "sales-playbook")?.required).toBe(true);
    expect(skills.find((x) => x.name === "supplier-emails")).toEqual({
      name: "supplier-emails",
      description: DESCRIPTION,
    });
    expect(ev.turn.moreInstalled).toBeUndefined();
  });

  it("ocw_skill_read returns its SKILL.md with the delivered frontmatter rewritten and version = its manifest sha", async () => {
    const [skill] = await q(
      "select id from app.skills where owner_user_id = $1 and name = 'supplier-emails'",
      [s.samId],
    );
    const skillId = skill!.id as string;
    const version = await versionOf(skillId);
    const ev = await novaTurn();
    const res = await read(ev, "supplier-emails");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      name: "supplier-emails",
      file: "SKILL.md",
      version: version.manifest_sha256,
      text: rewriteDeliveredSkillMd(await storedSkillMd(version.id as string)),
      files: ["SKILL.md"],
      untrusted: false,
    });
    expect(String(res.body?.text)).toContain("Be brief. Name the order number.");
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
    expect(await tainted(ev.eventId)).toBe(false);

    // One use row, ids only; the audit names the skill by id, never by name or text.
    const uses = await usesOf(skillId);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      skill_id: skillId,
      version_id: version.id,
      surface: "bot",
      user_id: s.samId,
      agent_id: novaId,
      conversation_id: chatId,
      work_session_id: null,
    });
    const [audit] = await q(
      "select metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
      [TOOL, ev.eventId],
    );
    expect(audit!.metadata).toMatchObject({ eventId: ev.eventId, skillId, reason: null });
    expect(audit!.metadata.skill).toBeUndefined();
    expect(JSON.stringify(audit)).not.toContain("Be brief");
  });

  it("a stored SKILL.md's allowed-tools never reach the bot; other files read whole or paged", async () => {
    const md = [
      "---",
      "name: report-format",
      "description: How Ana formats weekly reports.",
      "allowed-tools: Bash(git:*) Read",
      "license: MIT",
      "---",
      "",
      "# Report format",
      "",
      "Use the reference file.",
      "",
    ].join("\n");
    const reference = `${"line of reference text\n".repeat(3_500)}END\n`;
    expect(Buffer.byteLength(reference)).toBeGreaterThan(STORE_SKILL_LIMITS.readBytes);
    const seeded = await seedInstalledForAna(s.samId, "report-format", {
      description: "How Ana formats weekly reports.",
      files: [
        { path: "SKILL.md", text: md },
        { path: "reference.md", text: reference },
      ],
    });
    const ev = await novaTurn();
    const main = await read(ev, "report-format");
    expect(main.body).toMatchObject({
      ok: true,
      file: "SKILL.md",
      version: seeded.manifestSha256,
      files: ["SKILL.md", "reference.md"],
      untrusted: false,
    });
    const text = String(main.body?.text);
    expect(text).toBe(rewriteDeliveredSkillMd(md));
    expect(text).not.toContain("allowed-tools");
    expect(text).toContain("Use the reference file.");

    const first = await read(ev, "report-format", { file: "reference.md" });
    expect(first.body).toMatchObject({
      ok: true,
      file: "reference.md",
      nextOffset: STORE_SKILL_LIMITS.readBytes,
    });
    const rest = await read(ev, "report-format", { file: "reference.md", offset: first.body?.nextOffset });
    expect(rest.body?.nextOffset).toBeUndefined();
    expect(`${first.body?.text}${rest.body?.text}`).toBe(reference);

    expect((await read(ev, "report-format", { file: "missing.md" })).body).toEqual(
      refusalOf("skill_not_found"),
    );
    expect((await usesOf(seeded.skillId)).length).toBe(3);
  });

  it("names resolve system → mandatory → installed", async () => {
    // Mia's own brand-voice, shared with Ana and installed by her, loses to the company's mandatory one.
    const mias = await seedInstalledForAna(s.alexId, "brand-voice", { body: "# Brand voice (Mia)\n" });
    await s.su.query(
      "insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by) values ($1, $2, $3, 'use', $4)",
      [s.orgA, mias.skillId, s.samId, s.alexId],
    );
    // A store row named like a system skill (only a direct write makes one) never answers to that name.
    await seedInstalledForAna(s.samId, "about-ocw", { body: "# Not the platform's text\n" });

    const ev = await novaTurn();
    const names = (ev.turn.skills as Json[]).map((x) => x.name);
    expect(names.filter((n) => n === "brand-voice")).toHaveLength(1);
    expect(names.filter((n) => n === "about-ocw")).toHaveLength(1);

    const brand = await read(ev, "brand-voice");
    expect(brand.body).toMatchObject({ ok: true, version: brandVoice.manifestSha256 });
    expect(String(brand.body?.text)).toContain("Brand voice (company)");
    expect(await usesOf(mias.skillId)).toEqual([]);

    // The 07.26 about-ocw read is unchanged: the shipped text, version and files; no use row.
    const system = await systemSkills();
    const shipped = system.read("about-ocw", undefined);
    if (!shipped.ok) throw new Error("about-ocw must be readable");
    const usesBefore = (await q("select count(*)::int as n from app.skill_uses"))[0]!.n as number;
    const about = await read(ev, "about-ocw");
    expect(about.body).toEqual({
      ok: true,
      name: "about-ocw",
      file: "SKILL.md",
      version: shipped.version,
      // A personal agent reads its own pages as links it can send.
      text: shipped.text.replaceAll("/agent/<agent-id>/", `/agent/${novaId}/`),
      files: [...shipped.files],
    });
    expect((await q("select count(*)::int as n from app.skill_uses"))[0]!.n).toBe(usesBefore);
    // `onboarding` (internal) still answers like an unknown skill.
    expect((await read(ev, "onboarding")).body).toEqual(refusalOf("skill_not_found"));
    expect((await read(ev, "no-such-skill")).body).toEqual(refusalOf("skill_not_found"));
  });

  it("the read answers untrusted false for Ana's own skill and true for a skill authored by someone else or flagged outside content; a flagged read taints the turn", async () => {
    // Ana's own: clean.
    const own = await novaTurn();
    expect((await read(own, "supplier-emails")).body).toMatchObject({ ok: true, untrusted: false });
    expect(await tainted(own.eventId)).toBe(false);

    // Mia's skill shared with Ana: untrusted, and the turn is tainted afterwards.
    await seedInstalledForAna(s.alexId, "mia-notes", { body: "# Mia's notes\n" });
    const notes = await q("select id from app.skills where name = 'mia-notes'");
    await s.su.query(
      "insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by) values ($1, $2, $3, 'use', $4)",
      [s.orgA, notes[0]!.id, s.samId, s.alexId],
    );
    const shared = await novaTurn();
    expect((await read(shared, "mia-notes")).body).toMatchObject({ ok: true, untrusted: true });
    expect(await tainted(shared.eventId)).toBe(true);

    // The company's mandatory skill (Sam authored it) is not Ana's either.
    const company = await novaTurn();
    expect((await read(company, "brand-voice")).body).toMatchObject({ ok: true, untrusted: true });
    expect(await tainted(company.eventId)).toBe(true);

    // A skill Ana saved from a tainted turn: its version is flagged, so it reads untrusted.
    const dirty = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [dirty.eventId]);
    const webId = await saveThroughCard("web-findings", dirty);
    expect((await versionOf(webId)).manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(
      (await q("select outside_content from app.skill_versions where skill_id = $1", [webId]))[0]!
        .outside_content,
    ).toBe(true);
    const later = await novaTurn();
    expect((await read(later, "web-findings")).body).toMatchObject({ ok: true, untrusted: true });
    expect(await tainted(later.eventId)).toBe(true);
  });

  it("in a channel turn whose readers include Mia the personal skill is not listed and its read answers skill_audience_too_wide to Ana, who reads it (07.27-29, D-21)", async () => {
    // Scout reads a Sales skill installed for it in Ana's DM, never in a private channel Mia reads.
    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.victorId,
      scope: "unit",
      unitId: salesId,
      name: "sales-scripts",
      install: { subject: "agent", subjectId: s.scoutId, mandatory: false },
    });
    const dm = await turnIn(s.sam, s.samDm, s.scoutId);
    expect((dm.turn.skills as Json[]).map((x) => x.name)).toContain("sales-scripts");
    expect((await read(dm, "sales-scripts")).body).toMatchObject({ ok: true, name: "sales-scripts" });

    const room = (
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
    const handle = (await q("select username from app.agents where id = $1", [s.scoutId]))[0]!
      .username as string;
    const inRoom = await turnIn(s.sam, room, s.scoutId, `@${handle} which script?`);
    expect((inRoom.turn.skills as Json[]).map((x) => x.name)).not.toContain("sales-scripts");
    // Ana (Sales) reads the skill, so the refusal may say why (07.27-29); Mia's own turn would answer not found.
    expect((await read(inRoom, "sales-scripts")).body).toEqual(refusalOf("skill_audience_too_wide"));

    // Nova's turn moved into that channel: Ana's personal skill is refused there too (the turn's conversation decides).
    const moved = await novaTurn();
    expect((await read(moved, "supplier-emails")).body).toMatchObject({ ok: true });
    await s.su.query("update app.agent_turns set conversation_id = $2 where event_id = $1", [
      moved.eventId,
      room,
    ]);
    expect((await read(moved, "supplier-emails")).body).toEqual(refusalOf("skill_audience_too_wide"));
    expect((await read(moved, "about-ocw")).body).toMatchObject({ ok: true, name: "about-ocw" });
  });

  it(`store reads have the ${SKILL_LIMITS.readsPerTurn}-read cap (07.27-29: system reads do not count): the ${SKILL_LIMITS.readsPerTurn + 1}th answers skill_turn_limit and writes no use row`, async () => {
    const [skill] = await q(
      "select id from app.skills where owner_user_id = $1 and name = 'supplier-emails'",
      [s.samId],
    );
    const before = (await usesOf(skill!.id as string)).length;
    const ev = await novaTurn();
    expect((await read(ev, "about-ocw")).body?.ok).toBe(true);
    for (let i = 0; i < SKILL_LIMITS.readsPerTurn; i++) {
      expect((await read(ev, "supplier-emails")).body?.ok).toBe(true);
    }
    expect((await read(ev, "supplier-emails")).body).toEqual(refusalOf("skill_turn_limit"));
    expect((await read(ev, "about-ocw")).body?.ok).toBe(true);
    expect((await usesOf(skill!.id as string)).length).toBe(before + SKILL_LIMITS.readsPerTurn);
    const calls = await toolCalls(ev.eventId);
    expect(calls.filter((c) => c.decision === "allowed")).toHaveLength(SKILL_LIMITS.readsPerTurn + 2);
    expect(calls.filter((c) => c.decision === "denied")).toEqual([
      { decision: "denied", reason: "skill_turn_limit" },
    ]);
    // Reads never use the turn's budget of 8.
    expect(
      (await q("select tool_calls from app.agent_turns where event_id = $1", [ev.eventId]))[0]!.tool_calls,
    ).toBe(0);
  });

  it("Leo's cell reading Ana's skill name with his own turn answers skill_not_found; with Ana's turn, unknown_turn", async () => {
    const lex = await ok(s.eve.request("POST", "/api/v1/agents/personal", { name: "Lex" }) as Promise<Res>);
    await s.su.query("update app.agents set status = 'ready' where id = $1", [lex.agent.id]);
    await s.su.query("delete from app.agent_usage_daily");
    const msg = await ok(
      s.eve.request("POST", `/api/v1/conversations/${lex.dmId}/messages`, {
        body: "skills?",
      }) as Promise<Res>,
    );
    const [delivered] = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgB}`, msg.id],
    );
    const leoTurn = delivered!.payload as Json;
    expect((leoTurn.turn.skills as Json[]).map((x) => x.name)).not.toContain("supplier-emails");
    expect((await read(leoTurn, "supplier-emails", {}, tokenB)).body).toEqual(refusalOf("skill_not_found"));

    const ana = await novaTurn();
    const foreign = await read(ana, "supplier-emails", {}, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(await toolCalls(ana.eventId)).toEqual([]);
  });

  it(`${TURN_SKILLS_LISTED_MAX + 1} listable skills → ${TURN_SKILLS_LISTED_MAX} listed and moreInstalled: 1`, async () => {
    const listable = (await novaTurn()).turn.skills as Json[];
    expect(listable.length).toBeLessThan(TURN_SKILLS_LISTED_MAX);
    const missing = TURN_SKILLS_LISTED_MAX + 1 - listable.length;
    for (let i = 0; i < missing; i++) {
      await seedInstalledForAna(s.samId, `zz-extra-${String(i).padStart(2, "0")}`);
    }
    const ev = await novaTurn();
    expect(ev.turn.skills).toHaveLength(TURN_SKILLS_LISTED_MAX);
    expect(ev.turn.moreInstalled).toBe(1);
    const last = `zz-extra-${String(missing - 1).padStart(2, "0")}`;
    expect((ev.turn.skills as Json[]).map((x) => x.name)).not.toContain(last);
    // The skill that did not fit is still readable by name.
    expect((await read(ev, last)).body).toMatchObject({ ok: true, name: last });
  });
});
