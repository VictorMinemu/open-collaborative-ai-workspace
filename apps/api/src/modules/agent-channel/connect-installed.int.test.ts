import { randomBytes } from "node:crypto";
import { MeResponse, workspaceViewerKey } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import {
  type AdvancedStack,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../testing-advanced";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { authorize, type Json, ok } from "../../testing-connectors";

/**
 * ADR-0169: the sign-in of a chat's `connect` card from the installed desktop app. The system browser that finishes at
 * the provider has no workspace session, so the card's own sign-in ends as ADR-0116's does: the callback parks the
 * outcome and sends that browser to the starting machine's loopback with a one-time release, and only the session that
 * tapped the card, holding that release, finishes it. Both ways in: the service's own sign-in and the organization's
 * advanced connections. Real PostgreSQL + Redis; the providers are the in-process fakes.
 */

let s: AdvancedStack;
let f: ConnectFixture;

beforeAll(async () => {
  s = await startAdvancedStack();
  f = await startConnectFixture({}, s);
  await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
}, 240_000);
afterAll(async () => {
  await f?.stop();
});

async function asInstalled(client: TestClient, path: string, body: Json) {
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  return client.request("POST", path, body, {
    headers: {
      origin: "ocw-app://workspace",
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": workspaceViewerKey({
        sessionId: me.sessionId,
        userId: me.user.id,
        organizationId: me.organization.id,
      }),
      cookie: client.cookieHeader,
    },
  });
}
const complete = (client: TestClient, flowId: string, release: string) =>
  asInstalled(client, "/api/v1/connectors/oauth/complete", { flowId, release });

type Case = {
  way: string;
  /** A service nobody connected yet. */
  service(n: number): Promise<string>;
  deny(on: boolean): void;
  consent(authorizeUrl: string, decision: "allow" | "deny"): Promise<string>;
};
const hosted = ["Gmail", "Google Calendar", "Google Drive", "Outlook"];
const cases: Case[] = [
  {
    way: "the service's own sign-in",
    async service(n) {
      const name = ["Notion", "Figma", "Trello", "Miro"][n] as string;
      await f.registerService(name);
      return name;
    },
    deny: (on) => s.fake.setScenario(on ? { deny: true } : {}),
    consent: (url) => authorize(s, url),
  },
  {
    way: "advanced connections",
    service: async (n) => hosted[n] as string,
    deny: () => {},
    consent(url, decision) {
      const target = new URL(url);
      target.searchParams.set("decision", decision);
      return authorize(s, target.href);
    },
  },
];

describe.each(cases)("a connect card signed in from the installed app: $way", (c) => {
  /** Ana asks for a service in her private chat; answers its sign-in card. */
  async function ask(n: number) {
    const service = await c.service(n);
    const event = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: `conecta mi ${service}` });
    const res = await f.connect(event, { service, for: { kind: "me" } });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, card: "sign_in" });
    const row = (await f.requests()).find((r) => r.turn_event_id === event.eventId) as Json;
    const view = async () => (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
    return {
      service,
      view,
      messageId: row.card_message_id as string,
      path: `/api/v1/connect/${row.id}/sign-in`,
    };
  }
  /** The tap from the app, the provider, and a browser with no workspace session coming back. */
  async function signIn(card: Awaited<ReturnType<typeof ask>>, decision: "allow" | "deny" = "allow") {
    const loopback = { port: 45_678, flowToken: randomBytes(32).toString("base64url") };
    const { actionHash } = await card.view();
    const start = await ok(asInstalled(f.ana, card.path, { actionHash, loopback }));
    expect(Object.keys(start).sort()).toEqual(["authorizeUrl", "flowId"]);
    expect(start.authorizeUrl).not.toContain(loopback.flowToken);
    c.deny(decision === "deny");
    const target = new URL(await c.consent(start.authorizeUrl, decision));
    c.deny(false);
    const back = await fetch(`${s.stack.baseUrl}${target.pathname}${target.search}`, { redirect: "manual" });
    expect(back.status).toBe(303);
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    const url = new URL(back.headers.get("location") ?? "");
    expect(url.origin + url.pathname).toBe(`http://127.0.0.1:45678/ocw/connector/${loopback.flowToken}`);
    expect([...url.searchParams.keys()]).toEqual(["release"]);
    return { flowId: start.flowId as string, release: url.searchParams.get("release") as string };
  }
  const told = async (messageId: string) =>
    (
      await s.su.query(
        "select 1 from app.stream_events where type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$1",
        [messageId],
      )
    ).rowCount;

  it("connects, turns the card into its receipt and tells the agent once", async () => {
    const card = await ask(0);
    const { flowId, release } = await signIn(card);
    // Nothing is saved for a browser that only came back.
    expect(await card.view()).toMatchObject({ widget: "sign_in", state: "pending" });
    const done = await ok(complete(f.ana, flowId, release));
    expect(done).toMatchObject({ status: "connected" });
    expect(await card.view()).toMatchObject({ widget: "receipt", state: "done", outcome: "connected" });
    expect(await told(card.messageId)).toBe(1);
    const { rows } = await s.su.query("select owner_user_id from app.connector_accounts where id=$1", [
      done.accountId,
    ]);
    expect(rows).toEqual([{ owner_user_id: f.anaId }]);
    // One use.
    expect(await ok(complete(f.ana, flowId, release))).toEqual({ status: "failed", code: "flow_expired" });
    expect(await told(card.messageId)).toBe(1);
  });

  it("a refusal at the provider reads on the card, which offers to try again", async () => {
    const card = await ask(1);
    const { flowId, release } = await signIn(card, "deny");
    expect(await ok(complete(f.ana, flowId, release))).toEqual({ status: "failed", code: "access_denied" });
    expect(await card.view()).toMatchObject({
      widget: "sign_in",
      state: "failed",
      error: { code: "vendor_cancel", retryable: true },
    });
    const again = await signIn(card);
    expect(await ok(complete(f.ana, again.flowId, again.release))).toMatchObject({ status: "connected" });
    expect(await card.view()).toMatchObject({ widget: "receipt", state: "done" });
  });

  it("only the session that tapped, with its release, finishes it", async () => {
    const card = await ask(2);
    const { flowId, release } = await signIn(card);
    expect((await complete(f.ben, flowId, release)).status).toBe(404);
    const other = new TestClient(s.stack.baseUrl);
    const email = MeResponse.parse((await f.ana.request("GET", "/api/v1/me")).body).user.email;
    await ok(other.request("POST", "/api/auth/sign-in/email", { email, password: "another-long-password" }));
    expect((await complete(other, flowId, release)).status).toBe(404);
    expect(await ok(complete(f.ana, flowId, randomBytes(32).toString("base64url")))).toEqual({
      status: "failed",
      code: "session_mismatch",
    });
    expect(await ok(complete(f.ana, flowId, release))).toEqual({ status: "failed", code: "flow_expired" });
    expect(await card.view()).toMatchObject({ widget: "sign_in", state: "pending" });
    expect(await told(card.messageId)).toBe(0);
  });

  it("a web tap keeps the ordinary return, whatever body it sends", async () => {
    const card = await ask(3);
    const { actionHash } = await card.view();
    const loopback = { port: 45_678, flowToken: randomBytes(32).toString("base64url") };
    const start = await ok(f.ana.request("POST", card.path, { actionHash, loopback }));
    expect(Object.keys(start)).toEqual(["authorizeUrl"]);
    const target = new URL(await c.consent(start.authorizeUrl, "allow"));
    const back = await fetch(`${s.stack.baseUrl}${target.pathname}${target.search}`, { redirect: "manual" });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toContain("session_mismatch");
  });
});

it("an advanced return called before anyone consented never connects whoever consents later", async () => {
  const event = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Outlook" });
  await f.connect(event, { service: "Outlook", for: { kind: "me" } });
  const row = (await f.requests()).find((r) => r.turn_event_id === event.eventId) as Json;
  const view = async () => (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
  const { actionHash } = await view();
  const loopback = { port: 45_678, flowToken: randomBytes(32).toString("base64url") };
  const start = await ok(asInstalled(f.ana, `/api/v1/connect/${row.id}/sign-in`, { actionHash, loopback }));
  // Whoever started the flow calls its callback themselves, so its release lands on their own machine.
  const { pub } = s.stack.built.core.bus;
  let query: URLSearchParams | null = null;
  for (const key of await pub.keys("ocw:advanced:flow:*")) {
    const flow = JSON.parse((await pub.get(key)) ?? "{}") as Json;
    if (flow.installed?.loopback.flowToken === loopback.flowToken)
      query = new URLSearchParams({
        state: key.split(":").at(-1) as string,
        status: "success",
        connected_account_id: flow.externalAccountId,
      });
  }
  const back = await fetch(`${s.stack.baseUrl}/api/v1/connectors/advanced/callback?${query}`, {
    redirect: "manual",
  });
  const release = new URL(back.headers.get("location") ?? "").searchParams.get("release") as string;
  // Someone else follows the provider's link afterwards and consents.
  const consent = new URL(start.authorizeUrl);
  consent.searchParams.set("decision", "allow");
  await authorize(s, consent.href);
  expect(await ok(complete(f.ana, start.flowId, release))).toEqual({
    status: "failed",
    code: "token_exchange_failed",
  });
  const { rowCount } = await s.su.query(
    "select 1 from app.connector_accounts a join app.mcp_servers m on m.id = a.server_id where a.owner_user_id = $1 and m.id = $2",
    [f.anaId, row.server_id],
  );
  expect(rowCount).toBe(0);
  expect(await view()).toMatchObject({ widget: "sign_in", state: "failed", error: { retryable: true } });
});
