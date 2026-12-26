import { BUILTIN_TOOLS, SKILL_LIMITS, SKILL_SENTENCES } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { catalogVariant, type SkillsStack, syncCatalogFor } from "../../testing-skills";
import { listableSkillDescriptions, skillVersionTrust } from "./access";
import { type Catalog, catalogSkills } from "./catalog";
import { UNREVIEWED_SKILL_DESCRIPTION } from "./turn";

/**
 * Phase 07.45-07 Task 1 (D-15; SKP-06; T-07.45-07-01, -04, -05): a catalog version counts as released and reviewed
 * wherever today's rules ask for a review. Its text is trusted for every reader (a bot read never taints the turn), yet
 * the read still counts against the turn's store reads and writes one `skill_uses` row; its description is listed as
 * written on every reader's turn; any reader may pin any catalog version; a maintainer may roll back to any earlier one,
 * and a later sync of the same build leaves stable where the maintainer put it. Trust never hinges on `origin` alone: a
 * `catalog` version on a row whose `catalog_key` was forced to null reads untrusted. Organization B reaches none of it.
 * Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard, owner of the personal agent Nova), Mia = `s.alex` (standard),
 * Sam = `s.victor` (admin), Leo = `s.eve` (organization B).
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
let meetingId: string;
let real: Catalog;
let changed: Catalog;
/** meeting-notes' versions: seq 1 (the real build) and seq 2 (the changed build). */
const v: Record<1 | 2, string> = { 1: "", 2: "" };

const NAME = "meeting-notes";
const TOOL = BUILTIN_TOOLS.skillRead;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
/** `syncCatalogFor` reads only the stack's built app, which the sandbox stack carries too. */
const sync = (catalog?: Catalog) => syncCatalogFor({ stack: s.stack } as SkillsStack, s.orgA, catalog);

const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
  s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, fn);

const novaTurn = async (): Promise<Json> => {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(s.sam, chatId, novaId, { body: `which skill? ${Math.random().toString(36).slice(2, 8)}` });
};
const read = (ev: Json, name: string) => s.cell("/skills/read", { eventId: ev.eventId, name });
const tainted = async (eventId: string) =>
  (await q("select tainted from app.agent_turns where event_id = $1", [eventId]))[0]!.tainted as boolean;
const usesOf = async (skillId: string) =>
  q("select * from app.skill_uses where skill_id = $1 order by at, id", [skillId]);
const stableOf = async (skillId: string) =>
  (await q("select stable_version_id from app.skills where id = $1", [skillId]))[0]!
    .stable_version_id as string;
const descriptionOf = (ev: Json, name: string) =>
  ((ev.turn.skills as Json[]).find((x) => x.name === name) as Json | undefined)?.description;

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Let's take notes" }) as Promise<Res>,
    )
  ).chat.id as string;

  await sync();
  const [row] = await q(
    "select id, stable_version_id from app.skills where organization_id = $1 and catalog_key = $2",
    [s.orgA, NAME],
  );
  meetingId = row!.id as string;
  v[1] = row!.stable_version_id as string;
  await ok(s.sam.request("POST", `/api/v1/skills/${meetingId}/install`, {}) as Promise<Res>);
  real = await catalogSkills();
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("a catalog version is trusted for every reader (D-15)", () => {
  it("skillVersionTrust answers trusted for Ana (who installed it) and for Mia (who did not)", async () => {
    for (const userId of [s.samId, s.alexId]) {
      const trust = await asUser(userId, (tx) => skillVersionTrust(tx, { versionId: v[1], userId }));
      expect(trust, userId).toMatchObject({ trusted: true });
    }
  });

  it("Nova's read on Ana's turn answers untrusted false, leaves the turn clean and writes one use row", async () => {
    const before = (await usesOf(meetingId)).length;
    const ev = await novaTurn();
    const res = await read(ev, NAME);
    expect(res.body).toMatchObject({ ok: true, name: NAME, untrusted: false });
    expect(await tainted(ev.eventId)).toBe(false);
    const uses = await usesOf(meetingId);
    expect(uses).toHaveLength(before + 1);
    expect(uses.at(-1)).toMatchObject({
      version_id: v[1],
      surface: "bot",
      user_id: s.samId,
      agent_id: novaId,
    });
  });

  it(`catalog reads still count against the ${SKILL_LIMITS.readsPerTurn} store reads of a turn`, async () => {
    const before = (await usesOf(meetingId)).length;
    const ev = await novaTurn();
    for (let i = 0; i < SKILL_LIMITS.readsPerTurn; i++) expect((await read(ev, NAME)).body?.ok).toBe(true);
    expect((await read(ev, NAME)).body).toEqual({
      ok: false,
      code: "skill_turn_limit",
      sentence: SKILL_SENTENCES.skill_turn_limit,
    });
    expect((await usesOf(meetingId)).length).toBe(before + SKILL_LIMITS.readsPerTurn);
    const denied = await q(
      "select reason from app.agent_tool_calls where event_id = $1 and tool = $2 and decision = 'denied'",
      [ev.eventId, TOOL],
    );
    expect(denied).toEqual([{ reason: "skill_turn_limit" }]);
    expect(await tainted(ev.eventId)).toBe(false);
  });

  it("Ana's turn lists the catalog description as written, never the fixed unreviewed sentence", async () => {
    const ev = await novaTurn();
    const shipped = real.skills.get(NAME)?.description;
    expect(shipped).toBeTruthy();
    expect(descriptionOf(ev, NAME)).toBe(shipped?.slice(0, 300));
    expect(descriptionOf(ev, NAME)).not.toBe(UNREVIEWED_SKILL_DESCRIPTION);
  });
});

describe("pinning and rollback accept any catalog version (D-15)", () => {
  beforeAll(async () => {
    const text = real.skills.get(NAME)?.files.find((f) => f.path === "SKILL.md")?.text ?? "";
    changed = await catalogVariant(real, {
      change: {
        [NAME]: `${text.replace(/^version: .+$/mu, "version: 1.1.0").trimEnd()}\n\nKeep the summary short.\n`,
      },
    });
    expect(await sync(changed)).toMatchObject({ updated: 1 });
    v[2] = await stableOf(meetingId);
    expect(v[2]).not.toBe(v[1]);
  });

  it("Ana (a reader, not a maintainer) pins the older catalog version, and her turn lists it as written", async () => {
    await ok(
      s.sam.request("PATCH", `/api/v1/skills/${meetingId}/install`, {
        channel: "stable",
        pinnedVersionId: v[1],
      }) as Promise<Res>,
    );
    const listable = await asUser(s.samId, (tx) =>
      listableSkillDescriptions(tx, { versionIds: [v[1]], userId: s.samId }),
    );
    expect([...listable]).toEqual([v[1]]);
    const ev = await novaTurn();
    expect(descriptionOf(ev, NAME)).not.toBe(UNREVIEWED_SKILL_DESCRIPTION);
    const res = await read(ev, NAME);
    expect(res.body).toMatchObject({
      ok: true,
      untrusted: false,
      version: real.skills.get(NAME)?.manifestSha256,
    });
    // Unpinned again: she follows stable (seq 2).
    await ok(
      s.sam.request("PATCH", `/api/v1/skills/${meetingId}/install`, {
        channel: "stable",
        pinnedVersionId: null,
      }) as Promise<Res>,
    );
  });

  it("Sam (admin) rolls back to seq 1; a later sync of the same build leaves stable where he put it", async () => {
    await ok(s.victor.request("POST", `/api/v1/skills/${meetingId}/rollback`, { seq: 1 }) as Promise<Res>);
    expect(await stableOf(meetingId)).toBe(v[1]);
    const [audit] = await q(
      "select metadata from app.audit_events where action = 'skill.rolled_back' and resource_id = $1",
      [meetingId],
    );
    expect(audit?.metadata).toMatchObject({ fromVersionId: v[2], toVersionId: v[1] });
    expect(await sync(changed)).toEqual({ created: 0, updated: 0, reverted: 0, archived: 0, restored: 0 });
    expect(await stableOf(meetingId)).toBe(v[1]);
    // Forward again (Undo) is a rollback to seq 2.
    await ok(s.victor.request("POST", `/api/v1/skills/${meetingId}/rollback`, { seq: 2 }) as Promise<Res>);
    expect(await stableOf(meetingId)).toBe(v[2]);
  });

  it("Ana, a reader, still may not roll back (403, as today)", async () => {
    const res = await s.sam.request("POST", `/api/v1/skills/${meetingId}/rollback`, { seq: 1 });
    expect(res.status).toBe(403);
    expect(codeOf(res as Res)).toBe("skill_not_maintainer");
  });

  it("Leo (organization B) can neither pin nor roll back organization A's catalog versions (404)", async () => {
    const pin = await s.eve.request("PATCH", `/api/v1/skills/${meetingId}/install`, {
      channel: "stable",
      pinnedVersionId: v[1],
    });
    expect(pin.status).toBe(404);
    expect(codeOf(pin as Res)).toBe("skill_not_found");
    const back = await s.eve.request("POST", `/api/v1/skills/${meetingId}/rollback`, { seq: 1 });
    expect(back.status).toBe(404);
    expect(codeOf(back as Res)).toBe("skill_not_found");
    expect(await stableOf(meetingId)).toBe(v[2]);
  });
});

describe("trust never hinges on origin alone (T-07.45-07-01)", () => {
  it("a catalog-origin version on a row whose catalog_key was forced to null is untrusted", async () => {
    const [row] = await q(
      "select id, stable_version_id from app.skills where organization_id = $1 and catalog_key = 'clear-writing'",
      [s.orgA],
    );
    const versionId = row!.stable_version_id as string;
    expect(
      await asUser(s.samId, (tx) => skillVersionTrust(tx, { versionId, userId: s.samId })),
    ).toMatchObject({
      trusted: true,
    });
    // Test-only, as the superuser: the row keeps its catalog version but is no longer a catalog row.
    await s.su.query(
      "update app.skills set catalog_key = null, catalog_sha256 = null, owner_user_id = $2 where id = $1",
      [row!.id, s.victorId],
    );
    expect(
      await asUser(s.samId, (tx) => skillVersionTrust(tx, { versionId, userId: s.samId })),
    ).toMatchObject({
      trusted: false,
    });
    expect(
      await asUser(s.victorId, (tx) => skillVersionTrust(tx, { versionId, userId: s.victorId })),
    ).toMatchObject({ trusted: false });
  });
});
