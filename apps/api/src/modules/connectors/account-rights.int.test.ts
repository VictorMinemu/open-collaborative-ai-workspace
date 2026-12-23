import { type ConnectorAccountAudience, MODULE_CATALOG } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import { type ConnectorsStack, ok, startConnectorsStack } from "../../testing-connectors";
import { createPermissionService } from "../organization";
import { type AccountAudienceDecision, decideAccountAudience, decideAudienceChange } from "./account-rights";

/**
 * 07.40-05 (D-02, R-03, R-06; CC-02), success criterion 2 at the decision level: who may give a connector account to
 * whom, decided only by `decideAccountAudience`. A member gives an account only to themselves; the lead of Soporte only
 * to Soporte and the units below it, never to its parent (Ops), its sibling (Ventas) or the company; an admin
 * (`mcp.manage`) to anyone; a bot's account follows D-30. A deny on `connector.share` or `connector.*` and a module
 * deny on `connector.connect` still win. A unit, person or bot of another organization, or a deactivated member,
 * answers `target_not_found` (404), never a forbidden with details. Real PostgreSQL, the caller's own tenant lens.
 *
 * Cast: Víctor (admin), Sam (lead of Soporte), Alex (standard member, owner of the personal agent Nova), Dee
 * (deactivated), Eve (admin of another organization, with her own unit and bot).
 */

let s: ConnectorsStack;
let ops = "";
let soporte = "";
let soporteN2 = "";
let ventas = "";
let deeId = "";
let finanzasId = "";
let novaId = "";
let foreignUnit = "";
let foreignBot = "";

const perms = () => createPermissionService(s.stack.built.core);

function asUser<T>(userId: string, fn: (tx: Tx) => Promise<T>, organizationId = s.orgA): Promise<T> {
  return s.stack.built.core.db.withTenant({ organizationId, userId }, fn);
}

const decideFor = (userId: string, audience: ConnectorAccountAudience): Promise<AccountAudienceDecision> =>
  asUser(userId, (tx) => decideAccountAudience(tx, perms(), { kind: "user", userId }, audience));

const units = (...unitIds: string[]): ConnectorAccountAudience => ({ kind: "units", unitIds });
const people = (...userIds: string[]): ConnectorAccountAudience => ({ kind: "people", userIds });

async function expectAllowed(userId: string, audience: ConnectorAccountAudience, normalized = audience) {
  expect(await decideFor(userId, audience), JSON.stringify(audience)).toEqual({
    allowed: true,
    audience: normalized,
  });
}

async function expectRefused(
  userId: string,
  audience: ConnectorAccountAudience,
  code: "audience_not_allowed" | "target_not_found",
) {
  const d = await decideFor(userId, audience);
  expect(d.allowed, JSON.stringify(audience)).toBe(false);
  if (d.allowed) return;
  expect(d.refusal.code, JSON.stringify(audience)).toBe(code);
  expect(d.refusal.status).toBe(code === "target_not_found" ? 404 : 403);
  // A missing target never carries the resolver's reasons (nothing to learn about another organization).
  if (code === "target_not_found") expect(d.refusal.denial).toBeUndefined();
}

/** Inserts deny rules for the test's duration (the resolver reads rules on every decision). */
async function withDenies(
  rows: Array<{ subjectKind: string; subjectId: string | null; permission: string; scopeUnitId?: string }>,
  fn: () => Promise<void>,
): Promise<void> {
  const ids: string[] = [];
  try {
    for (const r of rows) {
      const res = await s.su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, $2, $3, $4, $5, 'deny') returning id`,
        [s.orgA, r.scopeUnitId ?? null, r.subjectKind, r.subjectId, r.permission],
      );
      ids.push(res.rows[0].id as string);
    }
    await fn();
  } finally {
    if (ids.length > 0)
      await s.su.query("delete from app.permission_rules where id = any($1::uuid[])", [ids]);
  }
}

beforeAll(async () => {
  s = await startConnectorsStack();
  const unit = async (who: TestClient, kind: string, name: string, parentId: string | null) =>
    (await ok(who.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  ops = await unit(s.victor, "department", "Ops", null);
  soporte = await unit(s.victor, "team", "Soporte", ops);
  soporteN2 = await unit(s.victor, "team", "Soporte N2", soporte);
  ventas = await unit(s.victor, "team", "Ventas", ops);
  // Only a member whose role is Lead (or Admin) can lead a unit.
  await s.su.query("update app.org_members set role = 'lead' where organization_id = $1 and user_id = $2", [
    s.orgA,
    s.samId,
  ]);
  await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.samId, role: "lead" }));
  await ok(
    s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.alexId, role: "member" }),
  );

  // Dee joins, then an admin deactivates her.
  const inv = await ok(
    s.victor.request("POST", "/api/v1/invitations", { email: "dee@example.test", role: "standard" }),
  );
  const dee = new TestClient(s.stack.baseUrl);
  deeId = (
    await ok(
      dee.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
        name: "Dee Gone",
        password: "another-long-password",
      }),
    )
  ).user.id as string;
  await s.su.query(
    "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
    [s.orgA, deeId],
  );

  const bot = { instructions: "You help.", modelProvider: "mock", modelId: "mock-1" };
  finanzasId = (
    await ok(s.victor.request("POST", "/api/v1/agents", { ...bot, name: "Finanzas", username: "finanzas" }))
  ).id as string;
  novaId = (await ok(s.alex.request("POST", "/api/v1/agents/personal", { name: "Nova" }))).agent.id as string;

  foreignUnit = await unit(s.eve, "department", "Evil Support", null);
  foreignBot = (await ok(s.eve.request("POST", "/api/v1/agents", { ...bot, name: "Evil", username: "evil" })))
    .id as string;
}, 240000);

afterAll(async () => {
  await s?.stop();
});

describe("a member gives an account only to themselves (D-02, T-07.40-05-02)", () => {
  it("owner, and people naming only themselves (normalized to owner), are allowed", async () => {
    await expectAllowed(s.alexId, { kind: "owner" });
    await expectAllowed(s.alexId, people(s.alexId), { kind: "owner" });
  });

  it("units, company and other people are refused", async () => {
    await expectRefused(s.alexId, units(soporte), "audience_not_allowed");
    await expectRefused(s.alexId, { kind: "company" }, "audience_not_allowed");
    await expectRefused(s.alexId, people(s.samId), "audience_not_allowed");
    await expectRefused(s.alexId, people(s.alexId, s.samId), "audience_not_allowed");
  });
});

describe("a lead gives an account only to the units they lead and below (T-07.40-05-01)", () => {
  it("Soporte and Soporte N2 are allowed", async () => {
    await expectAllowed(s.samId, units(soporte));
    await expectAllowed(s.samId, units(soporteN2));
    await expectAllowed(s.samId, units(soporte, soporteN2));
    await expectAllowed(s.samId, { kind: "owner" });
  });

  it("the parent, a sibling, a mix with either, the company and other people are refused", async () => {
    await expectRefused(s.samId, units(ops), "audience_not_allowed");
    await expectRefused(s.samId, units(ventas), "audience_not_allowed");
    await expectRefused(s.samId, units(soporte, ventas), "audience_not_allowed");
    await expectRefused(s.samId, { kind: "company" }, "audience_not_allowed");
    await expectRefused(s.samId, people(s.alexId), "audience_not_allowed");
  });

  it("a deny on connector.share or connector.* beats the lead grant (principle 6, T-07.40-05-04)", async () => {
    for (const permission of ["connector.share", "connector.*"]) {
      await withDenies([{ subjectKind: "user", subjectId: s.samId, permission }], async () => {
        const d = await decideFor(s.samId, units(soporte));
        expect(d, permission).toMatchObject({
          allowed: false,
          refusal: { code: "audience_not_allowed", status: 403, denial: { reason: "denied_by_rule" } },
        });
      });
    }
    await expectAllowed(s.samId, units(soporte));
  });
});

describe("an admin gives an account to anyone; a bot's account follows D-30", () => {
  it("every kind is allowed for mcp.manage", async () => {
    await expectAllowed(s.victorId, { kind: "owner" });
    await expectAllowed(s.victorId, { kind: "company" });
    await expectAllowed(s.victorId, units(ops, ventas, soporteN2));
    await expectAllowed(s.victorId, people(s.alexId, s.samId));
    await expectAllowed(s.victorId, { kind: "bot", agentId: finanzasId });
  });

  it("a personal agent's account is its owner's alone; a team bot's needs bot.configure and mcp.manage", async () => {
    await expectAllowed(s.alexId, { kind: "bot", agentId: novaId });
    await expectRefused(s.alexId, { kind: "bot", agentId: finanzasId }, "audience_not_allowed");
    await expectRefused(s.samId, { kind: "bot", agentId: finanzasId }, "audience_not_allowed");
    // Someone else's personal agent is not even visible: 404 for everyone, admins included.
    await expectRefused(s.victorId, { kind: "bot", agentId: novaId }, "target_not_found");
    await expectRefused(s.samId, { kind: "bot", agentId: novaId }, "target_not_found");
  });
});

describe("module access still wins (T-07.40-05-04)", () => {
  it("a member whose Bots module is off cannot create even an owner account", async () => {
    const botsOff = MODULE_CATALOG.bots.patterns.map((permission) => ({
      subjectKind: "user",
      subjectId: s.alexId,
      permission,
    }));
    expect(botsOff.some((r) => r.permission === "connector.connect")).toBe(true);
    await withDenies(botsOff, async () => {
      await expectRefused(s.alexId, { kind: "owner" }, "audience_not_allowed");
      await expectRefused(s.alexId, people(s.alexId), "audience_not_allowed");
    });
    await expectAllowed(s.alexId, { kind: "owner" });
  });

  it("a lead whose connector.connect is denied in their unit cannot give Soporte an account", async () => {
    await withDenies(
      [{ subjectKind: "everyone", subjectId: null, permission: "connector.connect", scopeUnitId: soporte }],
      async () => {
        await expectRefused(s.samId, units(soporte), "audience_not_allowed");
      },
    );
  });
});

describe("targets are the caller's tenant only (T-07.40-05-03)", () => {
  it("another organization's unit, person or bot answers target_not_found for every caller", async () => {
    for (const caller of [s.victorId, s.samId, s.alexId]) {
      await expectRefused(caller, units(foreignUnit), "target_not_found");
      await expectRefused(caller, people(s.eveId), "target_not_found");
      await expectRefused(caller, { kind: "bot", agentId: foreignBot }, "target_not_found");
    }
    // Even mixed with a target the lead could share with: the unknown id answers first.
    await expectRefused(s.samId, units(soporte, foreignUnit), "target_not_found");
    await expectRefused(s.victorId, people(s.alexId, s.eveId), "target_not_found");
  });

  it("a deactivated member, a deleted bot or an unknown id answers target_not_found", async () => {
    await expectRefused(s.victorId, people(deeId), "target_not_found");
    await expectRefused(s.victorId, people(s.alexId, deeId), "target_not_found");
    await expectRefused(s.victorId, units(deeId), "target_not_found");
    await expectRefused(s.victorId, { kind: "bot", agentId: soporte }, "target_not_found");
  });

  it("the other organization's admin decides nothing on this organization's ids", async () => {
    const d = await asUser(
      s.eveId,
      (tx) => decideAccountAudience(tx, perms(), { kind: "user", userId: s.eveId }, units(soporte)),
      s.orgB,
    );
    expect(d).toMatchObject({ allowed: false, refusal: { code: "target_not_found", status: 404 } });
  });
});

describe("changing an audience decides the old and the new one (R-03)", () => {
  const change = (userId: string, from: ConnectorAccountAudience, to: ConnectorAccountAudience) =>
    asUser(userId, (tx) =>
      decideAudienceChange(
        tx,
        perms(),
        { kind: "user", userId },
        from,
        to as Parameters<typeof decideAudienceChange>[4],
      ),
    );

  it("a personal or a bot account keeps its audience (audience_fixed)", async () => {
    for (const from of [
      { kind: "owner" },
      { kind: "bot", agentId: finanzasId },
    ] as ConnectorAccountAudience[]) {
      expect(await change(s.victorId, from, { kind: "company" })).toMatchObject({
        allowed: false,
        refusal: { code: "audience_fixed", status: 409 },
      });
    }
  });

  it("a lead moves an account within Soporte, never out of an audience they could not have given", async () => {
    expect(await change(s.samId, units(soporte), units(soporteN2))).toEqual({
      allowed: true,
      audience: units(soporteN2),
    });
    expect(await change(s.samId, { kind: "company" }, units(soporte))).toMatchObject({
      allowed: false,
      refusal: { code: "audience_not_allowed", status: 403 },
    });
    expect(await change(s.samId, units(soporte), units(ventas))).toMatchObject({
      allowed: false,
      refusal: { code: "audience_not_allowed", status: 403 },
    });
    expect(await change(s.victorId, units(soporte), { kind: "company" })).toEqual({
      allowed: true,
      audience: { kind: "company" },
    });
  });

  it("a change never turns a shared account into a personal one (people naming only the caller is not normalized)", async () => {
    expect(await change(s.samId, units(soporte), people(s.samId))).toMatchObject({
      allowed: false,
      refusal: { code: "audience_not_allowed", status: 403 },
    });
    expect(await change(s.victorId, units(soporte), people(s.victorId))).toEqual({
      allowed: true,
      audience: people(s.victorId),
    });
  });
});
