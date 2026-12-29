import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  BUILTIN_TOOLS,
  MAX_TOOL_CALLS_PER_TURN,
  SKILL_LIMITS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { systemSkills } from "../skills";

/**
 * 07.26-12 (AGS4-03; D-21, D-22, D-36; T-0726-12-*): `POST /agent-channel/v1/skills/read` (`ocw_skill_read`). Every bot
 * reads the platform's listed system skill `about-ocw` (and its sibling file) on a live turn: the stored turn decides,
 * each read is one `agent_tool_calls` row and one `bot.tool_call` audit with ids only, the read never taints the turn
 * and never uses its budget of 8, and a turn reads at most `SKILL_LIMITS.readsPerTurn` files. The internal `onboarding`
 * skill answers exactly like an unknown one. Real PostgreSQL + Redis.
 *
 * Cast (organization A): Ana = Sam Lee (standard member) owns the personal agent Nova; Finanzas is a team bot in Ana's
 * DM. Organization B (Leo = Eve) has its own cell token.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let finanzas: { id: string; dm: string };

const TOOL = BUILTIN_TOOLS.skillRead;
const SHIPPED = new URL("../skills/system/about-ocw/", import.meta.url);

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(who: TestClient, conversationId: string, agentId: string): Promise<Json> {
  // The mock bots' daily budget is not what this suite tests.
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(who, conversationId, agentId, {
    body: `how does Tandem work? ${randomUUID().slice(0, 6)}`,
  });
}

/** The cell's `ocw_skill_read` call for the delivered event `ev` (organization A's token by default). */
const read = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell("/skills/read", { eventId: ev.eventId, name: "about-ocw", ...extra }, ...(token ? [token] : []));

const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

const shipped = (file: string) => readFile(new URL(file, SHIPPED), "utf8");

/** The `ocw_skill_read` ledger of one turn, oldest first. */
const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at, id",
      [eventId, TOOL],
    )
  ).rows as Json[];

/** The `bot.tool_call` audits of `ocw_skill_read` for one event id, oldest first. */
const audits = async (eventId: string) =>
  (
    await s.su.query(
      "select actor_kind, agent_id, user_id, result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $2 and metadata->>'eventId' = $1 order by occurred_at, id",
      [eventId, TOOL],
    )
  ).rows as Json[];

const turnRow = async (eventId: string) =>
  (await s.su.query("select tool_calls, tainted from app.agent_turns where event_id = $1", [eventId]))
    .rows[0] as Json;

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  finanzas = await s.newBot("Finanzas");
  await s.su.query("update app.agents set status = 'ready' where id = any($1)", [[novaId, finanzas.id]]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: Finanzas and Nova read about-ocw (D-21, D-22)", () => {
  it("Finanzas (a team bot asked by Ana) and Nova (Ana's personal agent) read about-ocw on a live turn: its text, version and files", async () => {
    const skills = await systemSkills();
    const listed = skills.listed().find((x) => x.name === "about-ocw");
    expect(listed).toBeDefined();
    const main = await shipped("SKILL.md");

    for (const [agentId, dm] of [
      [finanzas.id, finanzas.dm],
      [novaId, novaDm],
    ] as const) {
      const ev = await turnIn(s.sam, dm, agentId);
      const res = await read(ev);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        name: "about-ocw",
        file: "SKILL.md",
        version: listed?.version,
        // The personal agent gets its own pages as real links, so it can send the person to Import.
        text: agentId === novaId ? main.replaceAll("/agent/<agent-id>/", `/agent/${novaId}/`) : main,
        files: ["SKILL.md", "where-to-find.md"],
      });
      expect(res.body?.version).toMatch(/^[0-9a-f]{64}$/);
      expect(String(res.body?.text).includes(`(\`/agent/${novaId}/import\`)`)).toBe(agentId === novaId);
      expect(String(res.body?.text ?? "").length).toBeGreaterThan(0);

      expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
      const audit = await audits(ev.eventId);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor_kind: "agent",
        agent_id: agentId,
        user_id: s.samId,
        result: "success",
      });
      expect(audit[0]?.metadata).toMatchObject({
        tool: TOOL,
        sourceKind: "builtin",
        reason: null,
        eventId: ev.eventId,
        skill: "about-ocw",
      });
    }
  });

  it("{ file: 'where-to-find.md' } returns that file; '../SKILL.md' and 'missing.md' answer skill_not_found", async () => {
    const ev = await turnIn(s.sam, finanzas.dm, finanzas.id);
    const sibling = await ok(read(ev, { file: "where-to-find.md" }));
    expect(sibling).toMatchObject({ ok: true, name: "about-ocw", file: "where-to-find.md" });
    expect(sibling.text).toBe(await shipped("where-to-find.md"));

    // A traversal never reaches the decision: the contract's `SkillFileName` (one `.md` segment, no leading dot) refuses
    // it at the boundary, and nothing is read, claimed or counted.
    const traversal = await read(ev, { file: "../SKILL.md" });
    expect(traversal.status).toBe(400);
    // A well-formed name the skill does not hold, or another case of a real one, is an unknown file.
    expect((await read(ev, { file: "missing.md" })).body).toEqual(refusalOf("skill_not_found"));
    expect((await read(ev, { file: "Skill.md" })).body).toEqual(refusalOf("skill_not_found"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "allowed", reason: null },
      { decision: "denied", reason: "skill_not_found" },
      { decision: "denied", reason: "skill_not_found" },
    ]);
  });
});

describe("the internal skill stays hidden (D-21; T-0726-12-I)", () => {
  it("{ name: 'onboarding' } answers skill_not_found, byte-identical to an unknown skill, and the ledger says the same", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    const internal = await read(ev, { name: "onboarding" });
    const unknown = await read(ev, { name: "no-such-skill" });
    expect(internal.status).toBe(200);
    expect(internal.body).toEqual(refusalOf("skill_not_found"));
    expect(JSON.stringify(internal.body)).toBe(JSON.stringify(unknown.body));

    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "skill_not_found" },
      { decision: "denied", reason: "skill_not_found" },
    ]);
    // Neither audit names the skill asked for: an internal skill leaves no trace an unknown one does not.
    const metas = (await audits(ev.eventId)).map((a) => a.metadata as Json);
    expect(metas).toHaveLength(2);
    expect(metas[0]).toEqual(metas[1]);
    expect(metas[0]).not.toHaveProperty("skill");
    expect(JSON.stringify(metas)).not.toContain("onboarding");
  });
});

describe("the per-turn cap of skill reads (D-22, D-36; T-0726-12-D)", () => {
  it("system reads stay uncapped (07.27-29, D-48): more than the cap of about-ocw reads in one turn all answer; refused reads are recorded", async () => {
    const ev = await turnIn(s.sam, finanzas.dm, finanzas.id);
    expect((await read(ev, { name: "no-such-skill" })).body).toEqual(refusalOf("skill_not_found"));
    for (let i = 0; i < SKILL_LIMITS.readsPerTurn + 2; i++) {
      const body = await ok(read(ev, i % 2 === 0 ? {} : { file: "where-to-find.md" }));
      expect(body.ok, `read ${i + 1}`).toBe(true);
    }
    // Store reads have the cap (skill-read-paging.int.test.ts); an unknown name is still only not found here.
    expect((await read(ev, { name: "no-such-skill" })).body).toEqual(refusalOf("skill_not_found"));

    const ledger = await toolCalls(ev.eventId);
    expect(ledger.filter((c) => c.decision === "allowed")).toHaveLength(SKILL_LIMITS.readsPerTurn + 2);
    expect(ledger.filter((c) => c.decision === "denied")).toEqual([
      { decision: "denied", reason: "skill_not_found" },
      { decision: "denied", reason: "skill_not_found" },
    ]);
  });

  it("ten reads leave the turn's budget of 8 untouched: a generic tool claim afterwards still has its 8 calls", async () => {
    const ev = await turnIn(s.sam, finanzas.dm, finanzas.id);
    // A counted, non-side-effecting tool every turn of Ana's carries (she may start Work Zone sessions).
    const generic = BUILTIN_TOOLS.workZoneProjects;
    expect(ev.turn.tools).toContain(generic);
    for (let i = 0; i < SKILL_LIMITS.readsPerTurn; i++) expect((await ok(read(ev))).ok).toBe(true);
    expect((await turnRow(ev.eventId)).tool_calls).toBe(0);

    for (let i = 0; i < MAX_TOOL_CALLS_PER_TURN; i++) {
      const gate = await s.cell("/tool-calls", {
        eventId: ev.eventId,
        agentId: finanzas.id,
        tool: generic,
        params: {},
      });
      expect(gate.body, `generic call ${i + 1}`).toMatchObject({ allowed: true });
    }
    const over = await s.cell("/tool-calls", {
      eventId: ev.eventId,
      agentId: finanzas.id,
      tool: generic,
      params: {},
    });
    expect(over.body).toMatchObject({ allowed: false, reason: "cap_reached" });
    expect((await turnRow(ev.eventId)).tool_calls).toBe(MAX_TOOL_CALLS_PER_TURN);
  });
});

describe("reading never taints (D-22)", () => {
  it("the turn stays untainted after reads, and an already tainted turn can still read", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect((await ok(read(ev))).ok).toBe(true);
    expect((await ok(read(ev, { file: "where-to-find.md" }))).ok).toBe(true);
    expect((await turnRow(ev.eventId)).tainted).toBe(false);

    const tainted = await turnIn(s.sam, finanzas.dm, finanzas.id);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [tainted.eventId]);
    expect((await ok(read(tainted))).ok).toBe(true);
    expect(await toolCalls(tainted.eventId)).toEqual([{ decision: "allowed", reason: null }]);
  });
});

describe("only a live turn of the cell's organization reads (T-0726-12-S)", () => {
  it("an unknown event id, organization B's cell token with Ana's turn and a turn Ana stopped → 404 unknown_turn, audited", async () => {
    const ev = await turnIn(s.sam, finanzas.dm, finanzas.id);

    const unknownId = randomUUID();
    const unknown = await read({ eventId: unknownId });
    expect(unknown.status).toBe(404);
    expect(codeOf(unknown)).toBe("unknown_turn");
    const unknownAudit = await audits(unknownId);
    expect(unknownAudit).toHaveLength(1);
    expect(unknownAudit[0]).toMatchObject({ actor_kind: "system", result: "denied" });
    expect(unknownAudit[0]?.metadata).toMatchObject({
      tool: TOOL,
      reason: "unknown_turn",
      eventId: unknownId,
    });

    // Leo's organization B has its own cell token; RLS hides organization A's turn from it.
    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const foreign = await read(ev, {}, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(await toolCalls(ev.eventId)).toEqual([]);

    // The contract body names the turn only: an agent id is not accepted (the stored turn says whose it is).
    const withAgent = await read(ev, { agentId: novaId });
    expect(withAgent.status).toBe(400);
    expect(await toolCalls(ev.eventId)).toEqual([]);

    const stopped = await turnIn(s.sam, novaDm, novaId);
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${stopped.eventId}/stop`) as Promise<Res>);
    const late = await read(stopped);
    expect(late.status).toBe(404);
    expect(codeOf(late)).toBe("unknown_turn");
    expect(await toolCalls(stopped.eventId)).toEqual([]);
  });
});

describe("rows and audits carry ids only (D-22)", () => {
  it("no audit or ledger row of a turn holds a line of the skill text or a refused file name", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect((await ok(read(ev))).ok).toBe(true);
    expect((await ok(read(ev, { file: "where-to-find.md" }))).ok).toBe(true);
    expect((await read(ev, { file: "secret-plan.md" })).body).toEqual(refusalOf("skill_not_found"));

    const metas = (await audits(ev.eventId)).map((a) => a.metadata as Json);
    expect(metas).toHaveLength(3);
    for (const m of metas) {
      expect(Object.keys(m).sort()).toEqual(
        ["eventId", "reason", "skill", "sourceId", "sourceKind", "target", "tool"].sort(),
      );
      expect(m.skill).toBe("about-ocw");
    }
    const rows = (
      await s.su.query(
        "select * from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at, id",
        [ev.eventId, TOOL],
      )
    ).rows as Json[];
    expect(rows.map((r) => [r.decision, r.reason, r.target])).toEqual([
      ["allowed", null, null],
      ["allowed", null, null],
      ["denied", "skill_not_found", null],
    ]);

    const raw = JSON.stringify({
      metas,
      rows,
      all: (
        await s.su.query("select metadata from app.audit_events where metadata->>'eventId' = $1", [
          ev.eventId,
        ])
      ).rows,
    });
    expect(raw).not.toContain("secret-plan");
    for (const file of ["SKILL.md", "where-to-find.md"]) {
      for (const line of (await shipped(file)).split("\n")) {
        if (line.trim().length >= 16) expect(raw, line).not.toContain(line.trim());
      }
    }
    // The server log lines of this suite never carry the skill text either.
    const logs = s.logs.join("\n");
    expect(logs).not.toContain("secret-plan");
  });
});
