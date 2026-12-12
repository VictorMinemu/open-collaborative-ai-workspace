import { createHash, randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  rewriteDeliveredSkillMd,
  SKILL_SENTENCES,
  type SkillRefusalCode,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, type Json, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { type SeededSkill, seedSkill } from "../../testing-skills";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { putSkillObject, skillObjectKey } from "../skills";

/**
 * 07.27-29 Task 2 (SKL-05; D-22, D-48): `ocw_skill_read { toSandbox: true }` copies a store skill into the bot's
 * sandbox under `/workspace/.skills/<name>/` in ONE sandbox call (an `ocw_sandbox_write`-kind call: the turn's sandbox
 * budget of 40 moves by one, one `sandbox.skill_copied` audit with ids and counts only). Every file is written with
 * `filesWrite` mode `overwrite` (text as UTF-8, binaries as base64), so sandboxd's helper writes regular, non-executable
 * files and nothing outside the prefix changes. The read is side-effecting (a tainted turn is refused `tainted` and
 * nothing is written); a turn without the sandbox answers `sandbox_unavailable` (the API without sandboxd is covered in
 * skills/audience.int.test.ts). Real PostgreSQL, Redis and Garage; the in-memory sandboxd.
 *
 * Cast (`startSandboxStack`): Ana = `s.sam` writes to the team bot Scout (sandbox on) in her DM; Sam = `s.victor`
 * (admin) authors the company skill `deploy-kit`, installed on Scout.
 */

let storage: TestStorage;
let s: SandboxStack;
let kit: SeededSkill;

const NAME = "deploy-kit";
const DIR = `.skills/${NAME}`;
const MD = [
  "---",
  `name: ${NAME}`,
  "description: Deploys the demo service.",
  "allowed-tools: Bash(rm:*)",
  "---",
  "",
  "# Deploy kit",
  "",
  "Run scripts/run.py from the copied folder.",
  "",
].join("\n");
const RUN_PY = "#!/usr/bin/env python3\nprint('deployed')\n";
const LOGO = new Uint8Array(4096).map((_, i) => (i * 31 + 7) % 256);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });
const target = () => ({ orgId: s.orgA, agentId: s.scoutId });
const calls = () => ({ ...s.sandboxd.stats().calls });

async function scoutTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(s.sam, s.samDm, s.scoutId, { body: `copy the kit ${randomUUID().slice(0, 6)}` });
}
const copy = (ev: Json, extra: Json = {}): Promise<Res> =>
  s.cell("/skills/read", { eventId: ev.eventId, name: NAME, toSandbox: true, ...extra });
const turnRow = async (eventId: string) =>
  (
    await q("select tainted, tool_calls, sandbox_calls from app.agent_turns where event_id = $1", [eventId])
  )[0]!;

/** A workspace file's bytes, read back through sandboxd (null when absent). */
async function fileOf(path: string): Promise<Buffer | null> {
  try {
    const r = (await s.stack.built.sandbox.client!.call("filesRead", {
      target: target(),
      path,
      offset: 0,
      limit: 262_144,
    })) as { content: string; encoding: "utf8" | "base64" };
    return Buffer.from(r.content, r.encoding === "base64" ? "base64" : "utf8");
  } catch {
    return null;
  }
}

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  await s.setPolicy({ enabled: true });

  kit = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.victorId,
    scope: "org",
    name: NAME,
    files: [
      { path: "SKILL.md", text: MD },
      { path: "scripts/run.py", text: RUN_PY },
    ],
    install: { subject: "agent", subjectId: s.scoutId, mandatory: false },
  });
  // The binary asset: its bytes in Garage under the ids-and-hash key, its row in the version (a direct write: the
  // version's counts and manifest stay the seeded ones, which nothing here reads).
  const store = s.stack.built.storage;
  if (!store) throw new Error("the stack has no object storage");
  const key = skillObjectKey(s.orgA, kit.skillId, sha(LOGO));
  await putSkillObject(store, key, LOGO);
  await s.su.query(
    `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
     values ($1, $2, 'assets/logo.png', 'binary', null, $3, $4, $5)`,
    [s.orgA, kit.versionId, key, LOGO.byteLength, sha(LOGO)],
  );
}, 300_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("toSandbox copies a skill into the bot's sandbox (D-22)", () => {
  it("toSandbox copies the whole skill into /workspace/.skills/<name>/ in one sandbox call, overwriting only under that prefix, files not executable", async () => {
    // What the workspace already holds: an old copy of the skill and a file of the bot's own.
    s.sandboxd.fake.seedFiles({
      target: target(),
      files: [
        { path: `${DIR}/SKILL.md`, base64: Buffer.from("# an old copy\n").toString("base64") },
        { path: "notes/keep.txt", base64: Buffer.from("mine\n").toString("base64") },
      ],
    });
    const ev = await scoutTurn();
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.sandboxWrite);
    expect((ev.turn.skills as Json[]).map((x) => x.name)).toContain(NAME);
    const before = calls();

    const res = await copy(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const delivered = rewriteDeliveredSkillMd(MD);
    const bytes = Buffer.byteLength(delivered) + Buffer.byteLength(RUN_PY) + LOGO.byteLength;
    expect(res.body).toEqual({
      ok: true,
      name: NAME,
      file: "SKILL.md",
      version: kit.manifestSha256,
      text: delivered,
      files: ["SKILL.md", "assets/logo.png", "scripts/run.py"],
      untrusted: true,
      copied: { dir: `/workspace/${DIR}/`, files: 3, bytes },
    });

    // The three files under the prefix, the binary byte-identical, the old SKILL.md overwritten (as delivered: no
    // allowed-tools), the bot's own file untouched.
    expect((await fileOf(`${DIR}/SKILL.md`))?.toString("utf8")).toBe(delivered);
    expect((await fileOf(`${DIR}/SKILL.md`))?.toString("utf8")).not.toContain("allowed-tools");
    expect((await fileOf(`${DIR}/scripts/run.py`))?.toString("utf8")).toBe(RUN_PY);
    expect(sha(new Uint8Array((await fileOf(`${DIR}/assets/logo.png`))!))).toBe(sha(LOGO));
    expect((await fileOf("notes/keep.txt"))?.toString("utf8")).toBe("mine\n");

    // Only writes reached sandboxd (an ensure may start the container first): no exec, no chmod, no move.
    const after = s.sandboxd.stats().calls;
    const delta = Object.fromEntries(
      Object.entries(after)
        .map(([op, n]) => [op, (n ?? 0) - (before[op] ?? 0)] as const)
        .filter(([, n]) => n > 0),
    );
    expect(delta.filesWrite).toBe(3);
    expect(Object.keys(delta).filter((op) => op !== "filesWrite" && op !== "ensure")).toEqual([
      // The readbacks above.
      "filesRead",
    ]);

    // One sandbox call: the read's row and the copy's row, one `sandbox.skill_copied` audit with ids and counts only.
    expect(
      await q(
        "select tool, target, decision, reason, status from app.agent_tool_calls where event_id = $1 order by created_at, id",
        [ev.eventId],
      ),
    ).toEqual([
      {
        tool: BUILTIN_TOOLS.skillRead,
        target: "skill_store",
        decision: "allowed",
        reason: null,
        status: null,
      },
      {
        tool: BUILTIN_TOOLS.sandboxWrite,
        target: "sandbox",
        decision: "allowed",
        reason: null,
        status: "ok",
      },
    ]);
    const audits = await q(
      "select metadata, result from app.audit_events where action = 'sandbox.skill_copied' and metadata->>'eventId' = $1",
      [ev.eventId],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.result).toBe("success");
    expect(audits[0]!.metadata).toEqual({
      eventId: ev.eventId,
      durationMs: expect.any(Number),
      skillId: kit.skillId,
      versionId: kit.versionId,
      files: 3,
      bytes,
    });
    const recorded = JSON.stringify(
      await q("select metadata from app.audit_events where metadata->>'eventId' = $1", [ev.eventId]),
    );
    for (const leak of ["deploy-kit", "run.py", "logo.png", ".skills", "deployed"]) {
      expect(recorded, leak).not.toContain(leak);
    }
  });

  it("toSandbox is side-effecting and counts once against the 40-per-turn budget", async () => {
    const ev = await scoutTurn();
    expect(await turnRow(ev.eventId)).toMatchObject({ sandbox_calls: 0, tool_calls: 0, tainted: false });
    expect((await copy(ev)).body).toMatchObject({ ok: true, copied: { files: 3 } });
    // One sandbox call; the side-effecting read also counts once on the budget of 8. Sam's skill is not Ana's: the
    // copy is untrusted, so the turn is tainted afterwards.
    expect(await turnRow(ev.eventId)).toEqual({ sandbox_calls: 1, tool_calls: 1, tainted: true });

    // On a tainted turn the claim refuses `tainted` and nothing is written.
    const writes = calls().filesWrite ?? 0;
    const again = await copy(ev);
    expect(again.status).toBe(403);
    expect(codeOf(again)).toBe("tainted");
    expect(calls().filesWrite ?? 0).toBe(writes);
    expect(await turnRow(ev.eventId)).toEqual({ sandbox_calls: 1, tool_calls: 1, tainted: true });
    const rows = await q(
      "select tool, decision, reason from app.agent_tool_calls where event_id = $1 order by created_at, id",
      [ev.eventId],
    );
    expect(rows.at(-1)).toEqual({ tool: BUILTIN_TOOLS.skillRead, decision: "denied", reason: "tainted" });
    // A plain read of the same skill still answers on the tainted turn (reads change nothing).
    expect((await s.cell("/skills/read", { eventId: ev.eventId, name: NAME })).body).toMatchObject({
      ok: true,
      name: NAME,
    });
  });

  it("toSandbox with a file copies that one file and answers its text", async () => {
    const ev = await scoutTurn();
    const res = await copy(ev, { file: "scripts/run.py" });
    expect(res.body).toMatchObject({
      ok: true,
      file: "scripts/run.py",
      text: RUN_PY,
      copied: { dir: `/workspace/${DIR}/`, files: 1, bytes: Buffer.byteLength(RUN_PY) },
    });
    const bin = await copy(await scoutTurn(), { file: "assets/logo.png" });
    expect(bin.body).toMatchObject({
      ok: true,
      file: "assets/logo.png",
      text: "",
      copied: { files: 1, bytes: LOGO.byteLength },
    });
    expect((await copy(await scoutTurn(), { file: "scripts/missing.py" })).body).toEqual(
      refusalOf("skill_not_found"),
    );
  });

  it("a bot without a sandbox answers sandbox_unavailable", async () => {
    await s.setBotSandbox(s.scoutId, false);
    try {
      const ev = await scoutTurn();
      expect(ev.turn.tools).not.toContain(BUILTIN_TOOLS.sandboxWrite);
      const writes = calls().filesWrite ?? 0;
      expect((await copy(ev)).body).toEqual(refusalOf("sandbox_unavailable"));
      expect(calls().filesWrite ?? 0).toBe(writes);
      expect(await turnRow(ev.eventId)).toEqual({ sandbox_calls: 0, tool_calls: 0, tainted: false });
      expect(
        await q("select decision, reason from app.agent_tool_calls where event_id = $1", [ev.eventId]),
      ).toEqual([{ decision: "denied", reason: "sandbox_unavailable" }]);
    } finally {
      await s.setBotSandbox(s.scoutId, true);
    }
  });
});

describe("toSandbox and the per-file paths (D-22)", () => {
  it("a system skill ignores toSandbox and reads as before", async () => {
    const ev = await scoutTurn();
    const res = await s.cell("/skills/read", { eventId: ev.eventId, name: "about-ocw", toSandbox: true });
    expect(res.body).toMatchObject({ ok: true, name: "about-ocw" });
    expect(res.body?.copied).toBeUndefined();
    expect((await turnRow(ev.eventId)).sandbox_calls).toBe(0);
  });
});
