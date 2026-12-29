import { randomUUID } from "node:crypto";
import { EMPTY_APPEARANCE } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * ADR-0163: a person's look (`PUT /me/appearance`) and the company's default (`/organization/appearance`, admins,
 * audited), both answered on `GET /me`.
 */

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let ana: TestClient;

// biome-ignore lint/suspicious/noExplicitAny: test helper returns loosely typed JSON bodies
const body = (r: { body: unknown }) => r.body as any;
const look = async (who: TestClient) => body(await who.request("GET", "/api/v1/me")).appearance;

const invite = async (email: string, name: string) => {
  const inv = await admin.request("POST", "/api/v1/invitations", { email, role: "standard" });
  const client = new TestClient(stack.baseUrl);
  const accepted = await client.request("POST", `/api/v1/invitations/${body(inv).id}/accept`, {
    name,
    password: "another-long-password",
  });
  expect(accepted.status).toBe(200);
  return { client, id: body(accepted).user.id as string };
};

const audited = async () =>
  (
    await su.query(
      "select organization_id, resource_id, metadata from app.audit_events where action = 'organization.appearance_updated' order by occurred_at",
    )
  ).rows;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Vera Admin",
    email: "vera@example.test",
    password: "correct-horse-battery",
    orgName: "Acme",
  });
  expect(setup.status).toBe(200);
  orgId = body(setup).organization.id;
  ({ client: sam, id: samId } = await invite("sam@example.test", "Sam Lee"));
  ({ client: ana } = await invite("ana@example.test", "Ana Gil"));
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a person's look", () => {
  it("is nothing until chosen, follows the person and touches nobody else", async () => {
    expect(await look(sam)).toEqual({ person: EMPTY_APPEARANCE, company: EMPTY_APPEARANCE });
    const set = await sam.request("PUT", "/api/v1/me/appearance", { theme: "dark", accent: "#0F766E" });
    expect(set.status).toBe(200);
    expect(body(set).user.id).toBe(samId);
    expect(body(set).appearance.person).toEqual({ ...EMPTY_APPEARANCE, theme: "dark", accent: "#0f766e" });

    // Another computer: a new session of the same person.
    const laptop = new TestClient(stack.baseUrl);
    await laptop.request("POST", "/api/auth/sign-in/email", {
      email: "sam@example.test",
      password: "another-long-password",
    });
    expect((await look(laptop)).person).toMatchObject({ theme: "dark", accent: "#0f766e" });
    expect((await look(ana)).person).toEqual(EMPTY_APPEARANCE);
  });

  it("moves only what was sent, keeps the person's other preferences, and null goes back to the default", async () => {
    await sam.request("PUT", "/api/v1/me/time-zone", { timeZone: "Europe/Madrid" });
    const set = await sam.request("PUT", "/api/v1/me/appearance", { clock: "h24", accent: null });
    expect(body(set).appearance.person).toEqual({ ...EMPTY_APPEARANCE, theme: "dark", clock: "h24" });
    expect(body(set).timeZone).toBe("Europe/Madrid");
  });

  it("refuses anything that is not one of the values", async () => {
    for (const bad of [
      {},
      { theme: "sepia" },
      { accent: "red" },
      { accent: "#0f766e;}*{display:none}" },
      { font: "Papyrus" },
      { css: "body{}" },
    ]) {
      expect((await sam.request("PUT", "/api/v1/me/appearance", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await new TestClient(stack.baseUrl).request("PUT", "/api/v1/me/appearance", {})).status).toBe(
      401,
    );
  });
});

describe("the company's look", () => {
  it("only an admin reads or changes it there; everyone receives it on /me under their own", async () => {
    for (const [method, sent] of [
      ["GET", undefined],
      ["PUT", { theme: "light" }],
    ] as const) {
      expect((await ana.request(method, "/api/v1/organization/appearance", sent)).status).toBe(403);
    }
    expect(await audited()).toEqual([]);

    const set = await admin.request("PUT", "/api/v1/organization/appearance", {
      accent: "#B45309",
      theme: "light",
    });
    expect(set.status).toBe(200);
    expect(body(set)).toEqual({ ...EMPTY_APPEARANCE, accent: "#b45309", theme: "light" });
    expect(body(await admin.request("GET", "/api/v1/organization/appearance"))).toEqual(body(set));
    expect(await look(ana)).toEqual({ person: EMPTY_APPEARANCE, company: body(set) });
    expect(await look(sam)).toMatchObject({ person: { theme: "dark" }, company: { theme: "light" } });
  });

  it("each change is audited with what moved, never the values; no change writes nothing", async () => {
    await admin.request("PUT", "/api/v1/organization/appearance", { theme: "light" });
    await admin.request("PUT", "/api/v1/organization/appearance", { accent: null, font: "inter" });
    expect(await audited()).toEqual([
      { organization_id: orgId, resource_id: orgId, metadata: { changed: ["accent", "theme"] } },
      { organization_id: orgId, resource_id: orgId, metadata: { changed: ["accent", "font"] } },
    ]);
  });

  it("refuses free CSS and unknown values", async () => {
    for (const bad of [{ accent: "url(//x.test)" }, { accent: "#12345" }, { font: "x" }, { theme: 1 }]) {
      expect((await admin.request("PUT", "/api/v1/organization/appearance", bad)).status).toBe(400);
    }
  });

  it("another organization's look never reaches these people", async () => {
    const other = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      other,
      `o-${other}`,
    ]);
    await su.query(
      "insert into app.organization_appearance (organization_id, accent, chat_style) values ($1, '#dc2626', 'sides')",
      [other],
    );
    expect((await look(ana)).company).toEqual({ ...EMPTY_APPEARANCE, theme: "light", font: "inter" });
    await admin.request("PUT", "/api/v1/organization/appearance", { clock: "h12" });
    const { rows } = await su.query(
      "select accent, chat_style, clock from app.organization_appearance where organization_id = $1",
      [other],
    );
    expect(rows).toEqual([{ accent: "#dc2626", chat_style: "sides", clock: null }]);
  });
});
