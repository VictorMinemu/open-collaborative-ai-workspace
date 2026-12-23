import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditRows, type ConnectorsStack, fails, ok, startConnectorsStack } from "../../testing-connectors";

/**
 * 07.41-12 (R-02, D-04; CC-11): the organization's switch "members can add services from the public list", on the
 * existing `GET/PUT /api/v1/bot-policy` (`bot.manage`). On by default, saved per organization, audited once with the
 * changed key, and shown with the public list's state (no address, error code or count reaches the browser). Real
 * PostgreSQL + Redis; this stack runs with `OCW_MCP_REGISTRY_URL=off` (air-gapped), so the list is off for the install.
 *
 * Cast: Víctor (`s.victor`) is organization A's admin, Sam a standard member of A; Eve (`s.eve`) is B's admin.
 * Whether the switch gates the public-list path is tested where that path runs: connect-find (`ocw_connect`),
 * connect-choice (Ask an admin), connector-find (`ocw_connector_find`, the proposal route) and `installForAsker`.
 */

let s: ConnectorsStack;

const column = async (orgId: string) =>
  (
    await s.su.query(
      "select member_registry_installs as on from app.bot_policies where organization_id = $1",
      [orgId],
    )
  ).rows[0]?.on as boolean | undefined;

const updates = async (orgId: string) => auditRows(s, orgId, ["bot_policy.updated"]);

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_MCP_REGISTRY_URL: "off" } });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the public list switch on the bot policy (R-02)", () => {
  it("a new organization reads it on, with the list off for this installation and nothing else about the list", async () => {
    const view = await ok(s.victor.request("GET", "/api/v1/bot-policy"));
    expect(view.memberRegistryInstalls).toBe(true);
    expect(view.registryList).toEqual({ state: "off", lastOkAt: null });
    expect(Object.keys(view.registryList).sort()).toEqual(["lastOkAt", "state"]);
    expect(await column(s.orgA)).toBeUndefined();
  });

  it("an admin turns it off: saved, audited once with the changed key; the same PUT again audits nothing", async () => {
    const before = (await updates(s.orgA)).length;
    const saved = await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
    expect(saved.memberRegistryInstalls).toBe(false);
    expect(saved.registryList).toEqual({ state: "off", lastOkAt: null });
    expect((await ok(s.victor.request("GET", "/api/v1/bot-policy"))).memberRegistryInstalls).toBe(false);
    expect(await column(s.orgA)).toBe(false);

    const rows = await updates(s.orgA);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      resource_id: s.orgA,
      user_id: s.victorId,
      metadata: { changed: ["memberRegistryInstalls"] },
    });

    await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
    expect(await updates(s.orgA)).toHaveLength(before + 1);
  });

  it("another field's save keeps the switch as it was, and turning it back on is audited again", async () => {
    const before = (await updates(s.orgA)).length;
    const other = await ok(s.victor.request("PUT", "/api/v1/bot-policy", { maxPersonalBotsPerUser: 4 }));
    expect(other.memberRegistryInstalls).toBe(false);
    expect((await updates(s.orgA)).at(-1)?.metadata).toEqual({ changed: ["maxPersonalBotsPerUser"] });

    const on = await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: true }));
    expect(on.memberRegistryInstalls).toBe(true);
    expect(await column(s.orgA)).toBe(true);
    const rows = await updates(s.orgA);
    expect(rows).toHaveLength(before + 2);
    expect(rows.at(-1)?.metadata).toEqual({ changed: ["memberRegistryInstalls"] });
  });

  it("a value that is not a boolean is refused and changes nothing", async () => {
    const before = (await updates(s.orgA)).length;
    await fails(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: "off" }), 400);
    expect(await column(s.orgA)).toBe(true);
    expect(await updates(s.orgA)).toHaveLength(before);
  });

  it("a member without the policy grain can neither read nor change it", async () => {
    const before = (await updates(s.orgA)).length;
    await fails(s.sam.request("GET", "/api/v1/bot-policy"), 403);
    await fails(s.sam.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }), 403);
    expect(await column(s.orgA)).toBe(true);
    expect(await updates(s.orgA)).toHaveLength(before);
  });

  it("organization B's admin reads and changes only B's switch", async () => {
    await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
    const aAudits = (await updates(s.orgA)).length;

    // B never saw A's value: its own default.
    expect((await ok(s.eve.request("GET", "/api/v1/bot-policy"))).memberRegistryInstalls).toBe(true);
    const bSaved = await ok(s.eve.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
    expect(bSaved.memberRegistryInstalls).toBe(false);
    await ok(s.eve.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: true }));

    // A keeps its own value and audit trail; B's changes are audited in B only.
    expect(await column(s.orgA)).toBe(false);
    expect(await column(s.orgB)).toBe(true);
    expect((await ok(s.victor.request("GET", "/api/v1/bot-policy"))).memberRegistryInstalls).toBe(false);
    expect(await updates(s.orgA)).toHaveLength(aAudits);
    const bRows = await updates(s.orgB);
    expect(bRows.map((r) => r.metadata)).toEqual([
      { changed: ["memberRegistryInstalls"] },
      { changed: ["memberRegistryInstalls"] },
    ]);
    expect(bRows.every((r) => r.resource_id === s.orgB && r.user_id === s.eveId)).toBe(true);
  });
});
