import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import type { ApiConnectorsStack } from "../../testing-api-connectors";
import { fakeItemsDefinition, seedApiConnector, startApiConnectorsStack } from "../../testing-api-connectors";
import {
  connectionRow,
  fails,
  fakeStats,
  type Json,
  join,
  ok,
  registerConnector,
  resetConnectorRateLimits,
} from "../../testing-connectors";
import { connectBridgeAccount, connectSecondAccount } from "../../testing-work-connectors";

/**
 * ADR-0173, plan 36-05: connected services inside a mini app. Ana makes the app and has the CRM; Ben and Cleo use the
 * app, Ben with a CRM account of his own. The page can only do what these routes allow, so they are called as it would.
 */
let s: ApiConnectorsStack;
let ana: TestClient;
let ben: TestClient;
let cleo: TestClient;
let anaId: string;
let benId: string;
let cleoId: string;
let crm: Json;

beforeAll(async () => {
  s = await startApiConnectorsStack();
  [ana, anaId] = await join(s, "ana@example.test", "Ana Prieto");
  [ben, benId] = await join(s, "ben@example.test", "Ben Sola");
  [cleo, cleoId] = await join(s, "cleo@example.test", "Cleo Marin");
  crm = await registerConnector(s, { name: "CRM" });
  for (const who of [ana, ben]) await connectBridgeAccount(s, who, crm.id);
}, 120_000);
afterAll(() => s?.stop());
beforeEach(() => resetConnectorRateLimits(s));

const guide = new URL("../apps/guide/", import.meta.url);
const example = () => ({
  ...JSON.parse(readFileSync(new URL("example.json", guide), "utf8")),
  html: readFileSync(new URL("example.html", guide), "utf8"),
});
const crmTools = ["whoami", "create_record"];
const uses = (service = "CRM", tools = crmTools, key = "crm") => [{ key, service, tools }];
async function make(extra: Json = { services: uses() }, people = [benId, cleoId]) {
  const { appId } = await ok(ana.request("POST", "/api/v1/apps", { ...example(), ...extra }));
  if (people.length)
    await ok(
      ana.request("POST", `/api/v1/apps/${appId}/shares`, {
        shares: people.map((id) => ({ kind: "person", id, role: "use" })),
      }),
    );
  return appId as string;
}
const path = (appId: string, rest = "") => `/api/v1/apps/${appId}/services${rest}`;
const versionOf = async (who: TestClient, appId: string) =>
  (await ok(who.request("GET", path(appId)))).versionId as string;
const view = async (who: TestClient, appId: string) =>
  (await ok(who.request("GET", path(appId)))).services[0] as Json;
const call = (who: TestClient, appId: string, tool: string, args: Json = {}, confirm?: string, key = "crm") =>
  ok(
    who.request("POST", path(appId, `/${key}/call`), {
      tool,
      arguments: args,
      ...(confirm ? { confirm } : {}),
    }),
  );
async function allow(who: TestClient, appId: string, key = "crm") {
  const { versionId, services } = await ok(who.request("GET", path(appId)));
  const shown = (services as Json[]).find((v) => v.key === key)!;
  return ok(
    who.request("POST", path(appId, `/${key}/allow`), {
      versionId,
      accountId: shown.accounts[0].id,
      tools: shown.tools.map((t: Json) => t.name),
    }),
  );
}
const upstream = async () => (await fakeStats(s)).mcpCalls;
const query = async (text: string, values: unknown[] = []): Promise<Json[]> =>
  (await s.su.query(text, values)).rows;
const subject = async (userId: string) =>
  String(((await connectionRow(s, userId, crm.id)) as Json).account_label).split("@")[0]!;
const called = async (appId: string) =>
  query(
    "select user_id, result, metadata from app.audit_events where resource_id = $1 and action = 'app.service_called' order by occurred_at desc",
    [appId],
  );

describe("what an app may ask for", () => {
  it("is declared by name, stored by id, and kept by the versions after it", async () => {
    const appId = await make();
    const stored = async () =>
      (
        await query(
          "select v.services from app.apps a join app.app_versions v on v.id = a.version_id where a.id = $1",
          [appId],
        )
      )[0]!.services;
    expect(await stored()).toEqual([{ key: "crm", serverId: crm.id, tools: crmTools }]);
    const { services: _, ...rest } = { ...example(), services: null };
    await ok(ana.request("POST", `/api/v1/apps/${appId}/versions`, rest));
    expect(await stored()).toHaveLength(1);
    await ok(ana.request("POST", `/api/v1/apps/${appId}/versions`, { ...rest, services: [] }));
    expect(await stored()).toEqual([]);
    const detail = await ok(ben.request("GET", `/api/v1/apps/${await make()}`));
    expect(detail.services).toEqual([{ key: "crm", name: "CRM" }]);
  });

  it("says in words what does not exist", async () => {
    const problem = async (services: Json[], who = ana) =>
      (await fails(who.request("POST", "/api/v1/apps", { ...example(), services }), 422, "app_invalid")).error
        .message as string;
    expect(await problem(uses("Billing"))).toContain('There is no service "Billing"');
    expect(await problem(uses("CRM", ["fly"]))).toContain('CRM has no tool "fly"');
    expect(await problem([...uses(), ...uses("CRM", ["whoami"], "again")])).toContain("each service once");
  });
});

describe("a call", () => {
  it("waits for the person, and then uses their own account and nobody else's", async () => {
    const appId = await make();
    const before = await upstream();
    expect(await call(ben, appId, "whoami")).toMatchObject({ status: "allow" });
    expect(await upstream()).toBe(before);
    expect(await view(ben, appId)).toMatchObject({
      name: "CRM",
      allowed: null,
      accounts: [{ kind: "own", usable: true }],
      tools: [
        { name: "whoami", changes: false },
        { name: "create_record", title: "Create record", changes: true },
      ],
    });
    await allow(ben, appId);
    const said = await call(ben, appId, "whoami");
    expect(said).toMatchObject({ status: "ok", isError: false });
    expect(said.text).toContain(await subject(benId));
    expect(said.text).not.toContain(await subject(anaId));
    // Ana made the app and still answers for herself.
    expect(await call(ana, appId, "whoami")).toMatchObject({ status: "allow" });
    expect(JSON.stringify(said)).not.toContain(crm.url);

    const [row] = await called(appId);
    expect(row).toMatchObject({
      user_id: benId,
      result: "success",
      metadata: { surface: "mini_app", tool: `${crm.safeName}__whoami`, confirmed: false, code: null },
    });
    expect(JSON.stringify(row)).not.toContain(await subject(benId));
    // What an app shows may come from there, so an agent that reads its data reads outside content.
    await allow(ana, appId);
    await call(ana, appId, "whoami");
    expect((await query("select outside_data from app.apps where id = $1", [appId]))[0]!.outside_data).toBe(
      true,
    );
  });

  it("that changes something is sent only as the person saw it", async () => {
    const appId = await make();
    await allow(ben, appId);
    const before = await upstream();
    const asked = await call(ben, appId, "create_record", { title: "Truck 7", note: "a\u200bb" });
    expect(asked).toMatchObject({
      status: "confirm",
      confirm: { service: "CRM", notices: { hiddenCharacters: true, maskedSecret: false } },
    });
    expect(JSON.stringify(asked.confirm.fields)).toContain("Truck 7");
    expect(asked.confirm.json).toContain("⟨U+200B⟩");
    const { hash } = asked.confirm;
    // Other words, another person or another app is another question.
    expect((await call(ben, appId, "create_record", { title: "Truck 8" }, hash)).status).toBe("confirm");
    const other = await make();
    await allow(ben, other);
    expect(
      (await call(ben, other, "create_record", { title: "Truck 7", note: "a\u200bb" }, hash)).status,
    ).toBe("confirm");
    expect(await upstream()).toBe(before);
    expect(
      await call(ben, appId, "create_record", { note: "a\u200bb", title: "Truck 7" }, hash),
    ).toMatchObject({ status: "ok" });
    expect(await upstream()).toBe(before + 1);
    expect((await called(appId))[0]!.metadata).toMatchObject({ confirmed: true });
    // What no screen can show whole is never asked about: a yes would cover words they did not see.
    expect(
      await call(ben, appId, "create_record", { title: "x", note: "\u200b".repeat(9_000) }),
    ).toMatchObject({
      status: "refused",
      code: "too_long",
    });
    expect(await upstream()).toBe(before + 1);
  });

  it("is refused for what the app never declared, or for more than was allowed", async () => {
    const appId = await make({ services: uses("CRM", ["whoami"]) });
    await allow(ben, appId);
    await fails(ben.request("POST", path(appId, "/crm/call"), { tool: "create_record" }), 422, "app_invalid");
    await fails(ben.request("POST", path(appId, "/mail/call"), { tool: "whoami" }), 422, "app_invalid");
    // The app asks for more now: what was allowed goes on, and the rest is asked about.
    await ok(ana.request("POST", `/api/v1/apps/${appId}/versions`, { ...example(), services: uses() }));
    expect(await view(ben, appId)).toMatchObject({ allowed: { label: expect.any(String) }, asksAgain: true });
    expect((await call(ben, appId, "whoami")).status).toBe("ok");
    expect((await call(ben, appId, "create_record", { title: "x" })).status).toBe("allow");
    // Nobody allows something they were not shown.
    const { accounts } = await view(ben, appId);
    await fails(
      ben.request("POST", path(appId, "/crm/allow"), {
        versionId: await versionOf(ben, appId),
        accountId: accounts[0].id,
        tools: ["whoami"],
      }),
      409,
      "app_changed",
    );
  });

  it("asks again when somebody else rewrites the page, and not when its author goes on with it", async () => {
    const appId = await make();
    await allow(ben, appId);
    const save = (who: TestClient) =>
      ok(who.request("POST", `/api/v1/apps/${appId}/versions`, { ...example(), services: uses() }));
    await save(ana);
    expect((await call(ben, appId, "whoami")).status).toBe("ok");
    await ok(
      ana.request("POST", `/api/v1/apps/${appId}/shares`, {
        shares: [{ kind: "person", id: cleoId, role: "edit" }],
      }),
    );
    const seen = await ok(ben.request("GET", path(appId)));
    await save(cleo);
    // Nor does a dialog that was open meanwhile count for what it did not show, or Ana's save hide who came before.
    await fails(
      ben.request("POST", path(appId, "/crm/allow"), {
        versionId: seen.versionId,
        accountId: seen.services[0].accounts[0].id,
        tools: crmTools,
      }),
      409,
      "app_changed",
    );
    await save(ana);
    expect((await ok(ben.request("GET", path(appId)))).writtenBy).toEqual(["Ana Prieto", "Cleo Marin"]);
    const before = await upstream();
    expect((await call(ben, appId, "whoami")).status).toBe("allow");
    expect(await view(ben, appId)).toMatchObject({ allowed: { label: expect.any(String) }, asksAgain: true });
    expect(await upstream()).toBe(before);
    await allow(ben, appId);
    expect((await call(ben, appId, "whoami")).status).toBe("ok");
    // Somebody he allowed goes back to an old version, or saves on top: nobody new.
    const { versions } = await ok(ana.request("GET", `/api/v1/apps/${appId}/versions`));
    await ok(ana.request("POST", `/api/v1/apps/${appId}/versions/${versions.at(-1).id}/restore`));
    expect((await call(ben, appId, "whoami")).status).toBe("ok");
    // A page of their own is their own word.
    await ok(
      ana.request("POST", `/api/v1/apps/${appId}/shares`, {
        shares: [{ kind: "person", id: benId, role: "edit" }],
      }),
    );
    await save(ben);
    expect(await view(ben, appId)).toMatchObject({ asksAgain: false });
    expect((await call(ben, appId, "whoami")).status).toBe("ok");
  });

  it("remembers everybody who wrote in the page, also when only the newest versions are kept", async () => {
    const appId = await make();
    await ok(
      ana.request("POST", `/api/v1/apps/${appId}/shares`, {
        shares: [{ kind: "person", id: cleoId, role: "edit" }],
      }),
    );
    await ok(cleo.request("POST", `/api/v1/apps/${appId}/versions`, { ...example(), services: uses() }));
    await s.su.query(
      `insert into app.app_versions select (jsonb_populate_record(v, jsonb_build_object('id', gen_random_uuid()))).*
         from app.app_versions v, generate_series(1, 205) where v.app_id = $1 and v.number = 1`,
      [appId],
    );
    const kept = await query("select author_id, number from app.app_versions where app_id = $1", [appId]);
    expect(kept.length).toBe(201);
    expect(kept.filter((r) => r.author_id === cleoId)).toEqual([{ author_id: cleoId, number: 2 }]);
    expect((await ok(ben.request("GET", path(appId)))).writtenBy).toEqual(["Ana Prieto", "Cleo Marin"]);
  });

  it("never uses an account of somebody else, or another one of theirs", async () => {
    const appId = await make();
    const theirs = (await view(ana, appId)).accounts[0].id;
    await fails(
      ben.request("POST", path(appId, "/crm/allow"), {
        versionId: await versionOf(ben, appId),
        accountId: theirs,
        tools: crmTools,
      }),
      404,
      "account_not_found",
    );
    const second = await connectSecondAccount(s, ben, crm.id, "Office");
    await ok(
      ben.request("POST", path(appId, "/crm/allow"), {
        versionId: await versionOf(ben, appId),
        accountId: second.id,
        tools: crmTools,
      }),
    );
    expect((await view(ben, appId)).allowed).toEqual({ accountId: second.id, label: "Office" });
    await call(ben, appId, "whoami");
    expect((await called(appId))[0]!.metadata.accountId).toBe(second.id);
    await s.su.query("delete from app.connector_accounts where id = $1", [second.id]);
    expect((await call(ben, appId, "whoami")).status).toBe("allow");
  });

  it("stops when the person takes it back, loses the app, or is not allowed the tool", async () => {
    const appId = await make();
    await allow(ben, appId);
    await ok(ben.request("POST", path(appId, "/crm/stop")));
    expect((await call(ben, appId, "whoami")).status).toBe("allow");
    await allow(ben, appId);
    await ok(ana.request("POST", `/api/v1/apps/${appId}/shares/remove`, { kind: "person", id: benId }));
    const before = await upstream();
    await fails(ben.request("POST", path(appId, "/crm/call"), { tool: "whoami" }), 404, "app_not_found");
    await fails(ben.request("GET", path(appId)), 404, "app_not_found");
    await query("update app.mcp_servers set org_enabled = false where id = $1", [crm.id]);
    try {
      expect(await call(ana, appId, "whoami")).toMatchObject({ status: "refused", code: "not_available" });
      expect(await view(ana, appId)).toMatchObject({ name: "CRM", tools: [], accounts: [] });
    } finally {
      await query("update app.mcp_servers set org_enabled = true where id = $1", [crm.id]);
    }
    expect(await upstream()).toBe(before);
  });

  it("without an account shows that there is none", async () => {
    const appId = await make();
    expect(await view(cleo, appId)).toMatchObject({ accounts: [], allowed: null });
    expect((await call(cleo, appId, "whoami")).status).toBe("allow");
  });

  it("follows the rules of the company, also for reading what others wrote", async () => {
    const appId = await make();
    await allow(ben, appId);
    const rule = async (row: Json, run: () => Promise<void>) => {
      const all: Json = {
        organization_id: s.orgA,
        tool_pattern: `${crm.safeName}__whoami`,
        mode: "always",
        approver_kind: "requester",
        ...row,
      };
      const columns = Object.keys(all);
      const [{ id } = {} as Json] = await query(
        `insert into app.tool_approval_policies (${columns.join(", ")}) values (${columns.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
        Object.values(all),
      );
      await run().finally(() => query("delete from app.tool_approval_policies where id = $1", [id]));
    };
    await rule({}, async () => {
      const asked = await call(ben, appId, "whoami");
      expect(asked.status).toBe("confirm");
      expect((await call(ben, appId, "whoami", {}, asked.confirm.hash)).status).toBe("ok");
    });
    // To Ben, an app of Ana's is outside content.
    await rule({ mode: "when_tainted" }, async () => {
      expect((await call(ben, appId, "whoami")).status).toBe("confirm");
    });
    const before = await upstream();
    await rule({ approver_kind: "users", approver_user_ids: [anaId] }, async () => {
      expect(await call(ben, appId, "whoami")).toMatchObject({ status: "refused", code: "approval_needed" });
    });
    expect(await upstream()).toBe(before);
    expect(
      (await called(appId)).some((r) => r.result === "denied" && r.metadata.code === "approval_needed"),
    ).toBe(true);
  });

  it("reaches a company's own API with the same rules, and shows neither its key nor its address", async () => {
    const api = await seedApiConnector(s, { owner: anaId, definition: fakeItemsDefinition(s.fakeRestBase) });
    const appId = await make(
      { services: uses(api.server.id as string, ["list_items", "create_item"], "items") },
      [],
    );
    await allow(ana, appId, "items");
    const read = await call(ana, appId, "list_items", {}, undefined, "items");
    expect(read).toMatchObject({ status: "ok" });
    const asked = await call(ana, appId, "create_item", { name: "Pallet" }, undefined, "items");
    expect(asked.status).toBe("confirm");
    const made = await call(ana, appId, "create_item", { name: "Pallet" }, asked.confirm.hash, "items");
    expect(made).toMatchObject({ status: "ok" });
    for (const hidden of [api.key, "fake-rest"])
      expect(JSON.stringify([read, asked, made])).not.toContain(hidden);
  });
});

describe("a grant", () => {
  it("is its person's alone, also in the database and in another company", async () => {
    const appId = await make();
    await allow(ben, appId);
    const { core } = s.stack.built;
    const seen = (userId: string, organizationId = s.orgA) =>
      core.db.withTenant({ organizationId, userId }, async (tx) => {
        const { sql } = await import("drizzle-orm");
        return (await tx.execute(sql`select 1 from app.app_service_grants where app_id = ${appId}`)).rows
          .length;
      });
    expect(await seen(benId)).toBe(1);
    expect(await seen(anaId)).toBe(0);
    expect(await seen(s.victorId)).toBe(0);
    expect(await seen(benId, "00000000-0000-4000-8000-00000000ffff")).toBe(0);
  });
});
