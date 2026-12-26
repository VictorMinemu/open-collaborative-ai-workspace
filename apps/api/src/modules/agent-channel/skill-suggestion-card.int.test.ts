import { AgentCardSkillSuggestion, SkillSuggestionActionResponse } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { type CatalogPack, catalogSkills } from "../skills";
import type { AgentTurnRow } from "./claim";
import { postSkillSuggestionCard, type SkillSuggestionDraftItem } from "./skill-suggestion-card";

/**
 * Phase 07.45-16 (D-25, D-26; SKP-11; T-07.45-16-01 … -06): the `skill_suggestion` platform card on real PostgreSQL and
 * Redis. The platform posts it for a turn's human (`postSkillSuggestionCard`, plan 18's find calls it); only that person
 * decides an item (`POST /api/v1/cards/:messageId/skill-suggestion`), through the skills module's install paths and its
 * owner-only dismissals; every reader gets each item's live state composed for them.
 *
 * Cast (`startSkillsStack`): Sam (admin) creates the team bot Finanzas; Ana and Mia share a group DM with it; Lia is in
 * organization A but not in that DM; Leo is organization B.
 */

let s: SkillsStack;
let finanzasId = "";
let group = "";
let everyday: CatalogPack;
let otherPack: CatalogPack;
/** Two catalog skills in no pack used on the cards here (A installs, B is put aside). */
let skillA = "";
let skillB = "";
/** A skill of `otherPack`, to show a dismissed pack never hides one of its skills. */
let otherPackSkill = "";

const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;
const decide = (c: TestClient, messageId: string, body: unknown) =>
  req(c, "POST", `/cards/${messageId}/skill-suggestion`, body);
const decided = async (c: TestClient, messageId: string, body: unknown) =>
  SkillSuggestionActionResponse.parse(await ok(decide(c, messageId, body)));
const viewOf = async (c: TestClient, messageId: string) => {
  const card = await ok(req(c, "GET", `/cards/${messageId}`));
  return AgentCardSkillSuggestion.parse(card.skillSuggestion);
};
const stateOf = (view: AgentCardSkillSuggestion, itemKey: string) =>
  view.items.find((i) => i.itemKey === itemKey)?.state;

/** Audit rows are append-only: each test reads only the rows written after its own mark. */
let mark = new Date(0);
const markAudits = async () => {
  mark = (await s.su.query("select clock_timestamp() as at")).rows[0]?.at as Date;
};
const audits = async (action: string) =>
  (
    await s.su.query(
      `select organization_id, user_id, agent_id, resource_type, resource_id, metadata from app.audit_events
        where action = $1 and occurred_at > $2 order by occurred_at, id`,
      [action, mark],
    )
  ).rows as Json[];

/** `who` mentions Finanzas in the group DM; its delivered turn row. */
async function turnOf(who: TestClient, whoId: string): Promise<AgentTurnRow> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    req(who, "POST", `/conversations/${group}/messages`, {
      body: `@finanzas which skills help me ${Math.random().toString(36).slice(2, 8)}`,
      mentions: [{ kind: "agent", id: finanzasId }],
    }),
  );
  const { core } = s.stack.built;
  const [turn] = await core.db.withTenant({ organizationId: s.orgA, userId: whoId }, (tx) =>
    tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.messageId, msg.id as string)),
  );
  if (!turn) throw new Error("no delivered turn");
  return turn;
}

const post = (turn: AgentTurnRow, query: string, items: SkillSuggestionDraftItem[]) =>
  postSkillSuggestionCard(s.stack.built.core, s.orgA, turn, { query, items });

/** The suggestion card posted for `turn` (the newest one when several). */
async function cardOf(turn: AgentTurnRow): Promise<string> {
  const rows = (
    await s.su.query(
      `select c.message_id from app.message_cards c join app.messages m on m.id = c.message_id
        where m.conversation_id = $1 and c.kind = 'skill_suggestion' and m.turn_event_id = $2
        order by m.created_at desc`,
      [group, turn.eventId],
    )
  ).rows as Json[];
  expect(rows.length, "a suggestion card for this turn").toBeGreaterThan(0);
  return rows[0]?.message_id as string;
}

const idOf = async (org: string, name: string) =>
  (await s.su.query("select id from app.skills where organization_id = $1 and catalog_key = $2", [org, name]))
    .rows[0]?.id as string;

let card = "";
let turn: AgentTurnRow;
const items = (): SkillSuggestionDraftItem[] => [
  { kind: "skill", skillId: skillA, reason: "You asked for a launch announcement." },
  { kind: "pack", packId: everyday.id, reason: "Useful for everyone." },
  { kind: "skill", skillId: skillB, reason: "For the weekly numbers." },
];

beforeAll(async () => {
  s = await startSkillsStack();
  const catalog = await catalogSkills();
  const ew = catalog.pack("everyday-work");
  if (!ew) throw new Error("the build has no Everyday work pack");
  everyday = ew;
  const others = catalog.packs.filter((p) => p.id !== ew.id);
  otherPack = others[0] as CatalogPack;
  const used = new Set([...ew.skills, ...otherPack.skills]);
  const free = others
    .slice(1)
    .flatMap((p) => p.skills)
    .filter((n) => !used.has(n));
  await syncCatalogFor(s, s.orgA);
  skillA = await idOf(s.orgA, free[0] as string);
  skillB = await idOf(s.orgA, free[1] as string);
  otherPackSkill = await idOf(s.orgA, otherPack.skills.find((n) => !ew.skills.includes(n)) as string);
  expect(skillA && skillB && otherPackSkill).toBeTruthy();

  finanzasId = (
    await ok(
      req(s.sam, "POST", "/agents", {
        name: "Finanzas",
        username: "finanzas",
        instructions: "You are Finanzas.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [finanzasId]);
  group = (
    await ok(
      req(s.ana, "POST", "/dms", {
        participants: [
          { kind: "user", id: s.miaId },
          { kind: "agent", id: finanzasId },
        ],
      }),
    )
  ).id as string;
  turn = await turnOf(s.ana, s.anaId);
  await markAudits();
  expect(await post(turn, "Write a press release", items())).toBe(true);
  card = await cardOf(turn);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("posting (D-25, D-26)", () => {
  it("posts one platform-owned card in the asker's thread, its payload ids and reasons only, and one ids-only audit", async () => {
    const [row] = (
      await s.su.query(
        `select c.kind, c.platform_owned, c.agent_id, c.fields, c.status, m.author_id, m.body
           from app.message_cards c join app.messages m on m.id = c.message_id where c.message_id = $1`,
        [card],
      )
    ).rows as Json[];
    expect(row).toMatchObject({ kind: "skill_suggestion", platform_owned: true, agent_id: finanzasId });
    const stored = JSON.stringify(row?.fields);
    expect(stored).toContain(s.anaId);
    expect(stored).not.toMatch(/press release/i);
    expect(row?.body).not.toMatch(/press release/i);
    const posted = await audits("skill.suggestion_posted");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ organization_id: s.orgA, user_id: s.anaId, agent_id: finanzasId });
    expect(posted[0]?.metadata).toEqual({
      messageId: card,
      items: 3,
      skillIds: [skillA, skillB],
      packIds: [everyday.id],
    });
    expect(JSON.stringify(posted[0])).not.toMatch(/launch announcement|press release/i);
  });

  it("the same turn and query is one card (idempotent, no second audit); a private turn posts nothing", async () => {
    await markAudits();
    expect(await post(turn, "  write a PRESS   release ", items())).toBe(true);
    const count = await s.su.query(
      `select count(*)::int as n from app.message_cards c join app.messages m on m.id = c.message_id
        where c.kind = 'skill_suggestion' and m.turn_event_id = $1`,
      [turn.eventId],
    );
    expect(count.rows[0]?.n).toBe(1);
    expect(await audits("skill.suggestion_posted")).toHaveLength(0);
    expect(await post({ ...turn, privateKind: "helper" }, "another need", items())).toBe(false);
    expect(await post(turn, "nothing", [])).toBe(false);
  });
});

describe("the per-viewer view (D-25)", () => {
  it("Ana, the asker, sees every item installable with its live title; Mia sees the same items without the asker's rights", async () => {
    const ana = await viewOf(s.ana, card);
    expect(ana.viewerIsAsker).toBe(true);
    expect(ana.askerId).toBe(s.anaId);
    expect(ana.items.map((i) => i.itemKey)).toEqual([`s:${skillA}`, `p:${everyday.id}`, `s:${skillB}`]);
    expect(ana.items.map((i) => i.state)).toEqual(["installable", "installable", "installable"]);
    expect(ana.items[1]).toMatchObject({
      kind: "pack",
      title: everyday.title,
      packId: everyday.id,
      skillCount: everyday.skills.length,
      reason: "Useful for everyone.",
    });
    const mia = await viewOf(s.mia, card);
    expect(mia.viewerIsAsker).toBe(false);
    expect(mia.items.map((i) => i.itemKey)).toEqual(ana.items.map((i) => i.itemKey));
  });
});

describe("deciding (D-25, T-07.45-16-01, -02, -03)", () => {
  it("nobody but the asker decides: Mia 403 not_card_asker, Lia (not in the DM) and Leo (organization B) 404", async () => {
    const body = { itemKey: `s:${skillA}`, action: "install" };
    await fails(decide(s.mia, card, body), 403, "not_card_asker");
    await fails(decide(s.lia, card, body), 404, "card_not_found");
    await fails(decide(s.leo, card, body), 404, "card_not_found");
    const installs = await s.su.query(
      "select count(*)::int as n from app.skill_installs where skill_id = $1",
      [skillA],
    );
    expect(installs.rows[0]?.n).toBe(0);
  });

  it("a strict body: an extra key or an unknown action is a 400; an item not on the card is 409 card_not_decidable", async () => {
    expect(
      (await decide(s.ana, card, { itemKey: `s:${skillA}`, action: "install", skillId: skillB })).status,
    ).toBe(400);
    expect((await decide(s.ana, card, { itemKey: `s:${skillA}`, action: "share" })).status).toBe(400);
    await fails(
      decide(s.ana, card, { itemKey: `s:${otherPackSkill}`, action: "install" }),
      409,
      "card_not_decidable",
    );
    await fails(decide(s.ana, card, { itemKey: "p:sales", action: "dismiss" }), 409, "card_not_decidable");
  });

  it("Install installs the skill for Ana through the install path, audits ids only, and a repeat is 409", async () => {
    await markAudits();
    const res = await decided(s.ana, card, { itemKey: `s:${skillA}`, action: "install" });
    expect(res).toEqual({ itemKey: `s:${skillA}`, state: "installed", installedSkillIds: [skillA] });
    const own = await s.su.query(
      "select subject, subject_id, installed_by from app.skill_installs where skill_id = $1",
      [skillA],
    );
    expect(own.rows).toEqual([{ subject: "user", subject_id: s.anaId, installed_by: s.anaId }]);
    const audit = await audits("skill.suggestion_installed");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({ messageId: card, skillId: skillA });
    expect(await audits("skill.installed")).toHaveLength(1);
    await fails(
      decide(s.ana, card, { itemKey: `s:${skillA}`, action: "install" }),
      409,
      "card_not_decidable",
    );
    await fails(
      decide(s.ana, card, { itemKey: `s:${skillA}`, action: "dismiss" }),
      409,
      "card_not_decidable",
    );
    expect(stateOf(await viewOf(s.ana, card), `s:${skillA}`)).toBe("installed");
    // Mia's view is hers: she has not installed it.
    expect(stateOf(await viewOf(s.mia, card), `s:${skillA}`)).toBe("installable");
  });

  it("Install pack installs every pack skill she lacks through the pack path, one audit with the count", async () => {
    await markAudits();
    const res = await decided(s.ana, card, { itemKey: `p:${everyday.id}`, action: "install" });
    expect(res.state).toBe("installed");
    expect(res.installedSkillIds).toHaveLength(everyday.skills.length);
    const audit = await audits("skill.suggestion_installed");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({
      messageId: card,
      packId: everyday.id,
      installed: everyday.skills.length,
    });
    expect(await audits("skill.pack_installed")).toHaveLength(1);
    await fails(
      decide(s.ana, card, { itemKey: `p:${everyday.id}`, action: "install" }),
      409,
      "card_not_decidable",
    );
    expect(stateOf(await viewOf(s.ana, card), `p:${everyday.id}`)).toBe("installed");
  });

  it("Not now writes one dismissal only Ana reads, audits it, and the item can no longer be decided", async () => {
    await markAudits();
    const res = await decided(s.ana, card, { itemKey: `s:${skillB}`, action: "dismiss" });
    expect(res).toEqual({ itemKey: `s:${skillB}`, state: "dismissed", installedSkillIds: [] });
    const rows = await s.su.query(
      "select user_id, skill_id, pack_key from app.skill_suggestion_dismissals where organization_id = $1",
      [s.orgA],
    );
    expect(rows.rows).toEqual([{ user_id: s.anaId, skill_id: skillB, pack_key: null }]);
    const audit = await audits("skill.suggestion_dismissed");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({ messageId: card, skillId: skillB });
    await fails(
      decide(s.ana, card, { itemKey: `s:${skillB}`, action: "dismiss" }),
      409,
      "card_not_decidable",
    );
    await fails(
      decide(s.ana, card, { itemKey: `s:${skillB}`, action: "install" }),
      409,
      "card_not_decidable",
    );
    expect(stateOf(await viewOf(s.ana, card), `s:${skillB}`)).toBe("dismissed");
    expect(stateOf(await viewOf(s.mia, card), `s:${skillB}`)).toBe("installable");

    // T-07.45-16-04: as Mia (her own tenant transaction), Ana's dismissal does not exist.
    const { core } = s.stack.built;
    const seen = await core.db.withTenant({ organizationId: s.orgA, userId: s.miaId }, (tx) =>
      tx.execute(sql`select count(*)::int as n from app.skill_suggestion_dismissals`),
    );
    expect((seen.rows[0] as { n: number }).n).toBe(0);
  });

  it("a dismissed pack does not hide one of its skills on a later card", async () => {
    const t = await turnOf(s.ana, s.anaId);
    expect(
      await post(t, "a pack", [
        { kind: "pack", packId: otherPack.id, reason: "For your role." },
        { kind: "skill", skillId: otherPackSkill, reason: "Just this one." },
      ]),
    ).toBe(true);
    const second = await cardOf(t);
    await markAudits();
    expect((await decided(s.ana, second, { itemKey: `p:${otherPack.id}`, action: "dismiss" })).state).toBe(
      "dismissed",
    );
    expect((await audits("skill.suggestion_dismissed"))[0]?.metadata).toEqual({
      messageId: second,
      packId: otherPack.id,
    });
    const view = await viewOf(s.ana, second);
    expect(stateOf(view, `p:${otherPack.id}`)).toBe("dismissed");
    expect(stateOf(view, `s:${otherPackSkill}`)).toBe("installable");
  });

  it("an archived skill is gone: shown as such and not decidable", async () => {
    const t = await turnOf(s.ana, s.anaId);
    expect(await post(t, "gone", [{ kind: "skill", skillId: otherPackSkill, reason: "Gone soon." }])).toBe(
      true,
    );
    const third = await cardOf(t);
    await s.su.query("update app.skills set state = 'archived', archived_at = now() where id = $1", [
      otherPackSkill,
    ]);
    try {
      expect(stateOf(await viewOf(s.ana, third), `s:${otherPackSkill}`)).toBe("gone");
      await fails(
        decide(s.ana, third, { itemKey: `s:${otherPackSkill}`, action: "install" }),
        409,
        "card_not_decidable",
      );
    } finally {
      await s.su.query("update app.skills set state = 'active', archived_at = null where id = $1", [
        otherPackSkill,
      ]);
    }
  });

  it("a deleted card message is no longer decidable", async () => {
    const t = await turnOf(s.ana, s.anaId);
    expect(await post(t, "deleted", [{ kind: "skill", skillId: otherPackSkill, reason: "Deleted." }])).toBe(
      true,
    );
    const fourth = await cardOf(t);
    await s.su.query("update app.messages set deleted_at = now() where id = $1", [fourth]);
    await fails(
      decide(s.ana, fourth, { itemKey: `s:${otherPackSkill}`, action: "install" }),
      409,
      "card_not_decidable",
    );
  });
});

describe("a pack decision is bound to the pack the card showed (07.45 WR-04)", () => {
  /** A pack sharing nothing with the packs and skills the other tests decide. */
  const boundPack = async (): Promise<CatalogPack> => {
    const taken = new Set(
      (
        await s.su.query("select catalog_key from app.skills where id = any($1::uuid[])", [
          [skillA, skillB, otherPackSkill],
        ])
      ).rows.map((r) => r.catalog_key as string),
    );
    for (const n of [...everyday.skills, ...otherPack.skills]) taken.add(n);
    const catalog = await catalogSkills();
    const pack = catalog.packs.find(
      (p) => p.id !== everyday.id && p.id !== otherPack.id && p.skills.every((n) => !taken.has(n)),
    );
    if (!pack) throw new Error("no free pack in the build");
    return pack;
  };
  type Field = { label: string; value: string };
  const fieldsOf = async (messageId: string): Promise<Field[]> =>
    (await s.su.query("select fields from app.message_cards where message_id = $1", [messageId])).rows[0]
      ?.fields as Field[];
  const rewritePackItem = async (messageId: string, edit: (item: Json) => Json) => {
    const fields = (await fieldsOf(messageId)).map((f) => {
      if (f.label !== "item") return f;
      const item = JSON.parse(f.value) as Json;
      return item.kind === "pack" ? { ...f, value: JSON.stringify(edit(item)) } : f;
    });
    await s.su.query("update app.message_cards set fields = $2::jsonb where message_id = $1", [
      messageId,
      JSON.stringify(fields),
    ]);
  };

  it("the card stores the pack's skills; Install pack installs only those still in the pack, never ones added since", async () => {
    const pack = await boundPack();
    const t = await turnOf(s.ana, s.anaId);
    expect(await post(t, "bound pack", [{ kind: "pack", packId: pack.id, reason: "For your role." }])).toBe(
      true,
    );
    const bound = await cardOf(t);
    const stored = (await fieldsOf(bound)).filter((f) => f.label === "item").map((f) => JSON.parse(f.value));
    expect(stored).toEqual([
      expect.objectContaining({ kind: "pack", packId: pack.id, skills: [...pack.skills] }),
    ]);

    // As if the card was shown before a release added the last two skills, and listed one the pack has since dropped.
    const shown = pack.skills.slice(0, pack.skills.length - 2);
    await rewritePackItem(bound, (item) => ({ ...item, skills: [...shown, "zz-dropped-since"] }));
    const view = await viewOf(s.ana, bound);
    expect(view.items[0]).toMatchObject({ state: "installable", skillCount: shown.length });

    const res = await decided(s.ana, bound, { itemKey: `p:${pack.id}`, action: "install" });
    const shownIds = await Promise.all(shown.map((n) => idOf(s.orgA, n)));
    expect([...res.installedSkillIds].sort()).toEqual([...shownIds].sort());
    expect(res.state).toBe("installed");
    const added = await Promise.all(pack.skills.slice(shown.length).map((n) => idOf(s.orgA, n)));
    const installs = await s.su.query(
      "select skill_id from app.skill_installs where subject = 'user' and subject_id = $1 and skill_id = any($2::uuid[])",
      [s.anaId, added],
    );
    expect(installs.rows).toEqual([]);
    await s.su.query(
      "delete from app.skill_installs where subject = 'user' and subject_id = $1 and skill_id = any($2::uuid[])",
      [s.anaId, shownIds],
    );
  });

  it("a pack item stored without its skills is not installable from the card", async () => {
    const pack = await boundPack();
    const t = await turnOf(s.ana, s.anaId);
    expect(await post(t, "no snapshot", [{ kind: "pack", packId: pack.id, reason: "For your role." }])).toBe(
      true,
    );
    const legacy = await cardOf(t);
    await rewritePackItem(legacy, ({ skills: _skills, ...rest }) => rest);
    await fails(
      decide(s.ana, legacy, { itemKey: `p:${pack.id}`, action: "install" }),
      409,
      "card_not_decidable",
    );
    const ids = await Promise.all(pack.skills.map((n) => idOf(s.orgA, n)));
    const installs = await s.su.query(
      "select skill_id from app.skill_installs where subject = 'user' and subject_id = $1 and skill_id = any($2::uuid[])",
      [s.anaId, ids],
    );
    expect(installs.rows).toEqual([]);
  });
});
