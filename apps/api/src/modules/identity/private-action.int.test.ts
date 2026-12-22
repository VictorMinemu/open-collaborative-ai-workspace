import { randomUUID } from "node:crypto";
import {
  KEY_IMPORT_LIMITS,
  MeResponse,
  PRIVATE_CONFIRMATION_HEADER,
  type PrivateAction,
  vaultCreateAction,
  workspaceViewerKey,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { keysFixture } from "../../testing-keys";
import * as identity from "./index";

const setup = keysFixture();
const url = "/api/v1/me/private-actions";
const action = {
  purpose: "key.update" as const,
  targetId: randomUUID(),
  revision: 2,
  selectionHash: "a".repeat(64),
};
const body = { currentPassword: "yet-another-long-password", action };

it("issues one short, session-bound confirmation and serializes competing claims", async () => {
  const { sam, eve, stack } = setup();
  const { core } = stack.built;
  const response = await sam.request("POST", url, body);
  expect(response.status).toBe(200);
  const proof = response.body?.proof;
  expect(typeof proof).toBe("string");
  if (typeof proof !== "string") throw new Error("Missing confirmation");
  const auth = await core.identity.authenticate({ cookie: sam.cookieHeader });
  const other = await core.identity.authenticate({ cookie: eve.cookieHeader });
  if (!auth || !other) throw new Error("Missing fixture session");
  const consume = (as = auth, expected: PrivateAction = action) =>
    identity.confirmPrivateAction(
      core,
      { auth: as, headers: { cookie: sam.cookieHeader, origin: WEB_ORIGIN, "x-ocw-confirmation": proof } },
      expected,
    );
  await expect(consume(auth, { ...action, purpose: "delegation.rule" })).rejects.toMatchObject({
    statusCode: 403,
  });
  await expect(consume(other)).rejects.toMatchObject({ statusCode: 403 });
  await expect(consume(auth, { ...action, revision: 3 })).rejects.toMatchObject({ statusCode: 403 });
  await expect(consume(auth, { ...action, selectionHash: "b".repeat(64) })).rejects.toMatchObject({
    statusCode: 403,
  });
  const attempts = await Promise.allSettled([consume(), consume()]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  expect(stack.logs.some((line) => line.includes(body.currentPassword) || line.includes(proof))).toBe(false);
});
it("rejects bearer credentials, a missing cookie, the wrong origin and incorrect password", async () => {
  const { sam } = setup();
  expect((await sam.request("POST", url, body, { noCookies: true })).status).toBe(401);
  expect(
    (await sam.request("POST", url, body, { headers: { authorization: `Bearer ${await sam.token()}` } }))
      .status,
  ).toBe(403);
  expect(
    (await sam.request("POST", url, body, { headers: { origin: "https://other.example.test" } })).status,
  ).toBe(403);
  expect((await sam.request("POST", url, { ...body, currentPassword: "incorrect" })).status).toBe(403);
  expect(
    (await sam.request("POST", url, { ...body, action: { ...action, secret: "unexpected" } })).status,
  ).toBe(400);
});

// ADR-0116: the installed client's original cookie session confirms private actions like the web.
const installed = "ocw-app://workspace";
async function installedHeaders(client: { request: TestRequest }, viewer?: string) {
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  return {
    origin: installed,
    "x-ocw-workspace": "installed",
    "x-ocw-viewer":
      viewer ??
      workspaceViewerKey({
        sessionId: me.sessionId,
        userId: me.user.id,
        organizationId: me.organization.id,
      }),
  };
}
type TestRequest = (
  method: string,
  path: string,
  body?: unknown,
  opts?: { headers?: Record<string, string>; noCookies?: boolean },
) => Promise<{ status: number; body: Record<string, unknown> | null }>;

it("issues and consumes a one-use proof from the installed origin with the exact viewer", async () => {
  const { sam, su, orgA } = setup();
  const headers = await installedHeaders(sam);
  const data = {
    name: "Installed",
    kind: "api_key",
    scope: "personal",
    allowedHosts: ["api.example.test"],
    value: randomUUID(),
  };
  const issue = async (as = headers) =>
    sam.request(
      "POST",
      url,
      { action: await vaultCreateAction(data), currentPassword: body.currentPassword },
      { headers: as },
    );
  const issued = await issue();
  expect(issued.status).toBe(200);
  const proof = String(issued.body?.proof);
  const create = (extra: Record<string, string> = {}) =>
    sam.request("POST", "/api/v1/keychain", data, {
      headers: { ...headers, [PRIVATE_CONFIRMATION_HEADER]: proof, ...extra },
    });
  expect((await create({ "x-ocw-viewer": `${randomUUID()}.x.y` })).status).toBe(403);
  expect((await create({ authorization: `Bearer ${await sam.token()}` })).status).toBe(403);
  expect(
    (
      await sam.request("POST", "/api/v1/keychain", data, {
        headers: { ...headers, [PRIVATE_CONFIRMATION_HEADER]: proof },
        noCookies: true,
      })
    ).status,
  ).toBeGreaterThanOrEqual(401);
  const created = await create();
  expect(created.status).toBe(201);
  expect(
    (await su.query("select id from app.vault_items where organization_id=$1 and name='Installed'", [orgA]))
      .rowCount,
  ).toBe(1);
  // One use only.
  expect((await create()).status).toBe(403);
  // A wrong viewer, a bearer credential or no cookie cannot obtain a proof either.
  for (const [extra, noCookies] of [
    [{ "x-ocw-viewer": `${randomUUID()}.x.y` }, false],
    [{ authorization: `Bearer ${await sam.token()}` }, false],
    [{}, true],
  ] as const) {
    const refused = await sam.request(
      "POST",
      url,
      { action: await vaultCreateAction(data), currentPassword: body.currentPassword },
      { headers: { ...headers, ...extra }, noCookies },
    );
    expect(refused.status).toBeGreaterThanOrEqual(401);
    expect(refused.status).toBeLessThan(404);
  }
});

it("keeps the personal export rule: the desktop client and its primary operation", async () => {
  const { sam } = setup();
  const headers = await installedHeaders(sam);
  expect((await sam.request("GET", "/api/v1/me/exports", undefined, { headers })).status).toBe(403);
  expect(
    (
      await sam.request("GET", "/api/v1/me/exports", undefined, {
        headers: { ...headers, "x-ocw-client": "desktop" },
      })
    ).status,
  ).not.toBe(403);
});

it("accepts a fixed raw member upload from the installed origin only with its own type and viewer", async () => {
  const { sam, stack } = setup();
  const headers = await installedHeaders(sam);
  const preview = (extra: Record<string, string>, bytes = Buffer.from('{"items":[]}')) =>
    fetch(`${stack.baseUrl}/api/v1/keychain/import/preview`, {
      method: "POST",
      headers: { cookie: sam.cookieHeader, "content-type": "application/octet-stream", ...extra },
      body: bytes,
    });
  const web = await preview({ origin: WEB_ORIGIN });
  const desktop = await preview(headers);
  expect(desktop.status).toBe(web.status);
  expect(desktop.status).not.toBe(403);
  expect((await preview({ ...headers, "x-ocw-viewer": `${randomUUID()}.x.y` })).status).toBe(403);
  expect([403, 415]).toContain((await preview({ ...headers, "content-type": "application/json" })).status);
  expect(
    (await preview({ ...headers }, Buffer.alloc(KEY_IMPORT_LIMITS.inputBytes + 1, 32))).status,
  ).toBeGreaterThanOrEqual(400);
});
