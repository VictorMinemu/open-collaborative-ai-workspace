import { isDeepStrictEqual } from "node:util";
import { MeResponse } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TestClient } from "../../testing";
import { pairSignedDevice } from "../../testing-device-grant";
import { mobileUser } from "../../testing-native-notices";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let w: SandboxStack;
beforeAll(async () => {
  w = await startSandboxStack();
}, 180000);
afterAll(async () => {
  await w?.stop();
});
const inbox = "/api/v1/approvals-inbox";
const mobile = { "x-ocw-client": "mobile" };
function read(client: TestClient, path: string, token: string) {
  return client.request("GET", path, undefined, {
    noCookies: true,
    headers: { ...mobile, authorization: `Bearer ${token}` },
  });
}

it("renews on the first-party mobile session, keeps a separate browser login and invalidates the bearer on logout", async () => {
  const phone = await mobileUser(w.stack.baseUrl);
  const signed = await phone.request("GET", "/api/auth/get-session");
  expect(signed.status).toBe(200);
  const access = await phone.token();
  const first = MeResponse.parse((await read(phone, "/api/v1/me", access)).body);
  expect(first.user.id).toBe(w.samId);
  expect(first.organization.id).toBe(w.orgA);
  const second = await phone.token();
  expect(MeResponse.parse((await read(phone, "/api/v1/me", second)).body).sessionId).toBe(first.sessionId);
  expect((await read(phone, inbox, second)).status).toBe(200);
  const row = await w.su.query("select client_kind from auth.session where id=$1", [first.sessionId]);
  expect(row.rows).toEqual([{ client_kind: "mobile" }]);
  expect((await phone.request("POST", "/api/auth/sign-out", {}, { headers: mobile })).status).toBe(200);
  for (const credential of [access, second]) {
    expect((await read(phone, inbox, credential)).status).toBe(401);
    expect(w.logs.some((line) => line.includes(credential))).toBe(false);
  }
  expect((await phone.request("GET", inbox)).status).toBe(401);
  expect((await w.sam.request("GET", inbox)).status).toBe(200);
});

it("requires a current user even on mobile, limits cookie requests to the trusted origin and exposes no unused exchange", async () => {
  const blank = new TestClient(w.stack.baseUrl);
  expect((await blank.request("GET", inbox, undefined, { headers: mobile })).status).toBe(401);
  const { identity } = w.stack.built.core;
  const approved = await pairSignedDevice(w.stack, w.victor);
  const device = await identity.signDeviceAccessToken(approved.claims);
  expect(isDeepStrictEqual(await identity.verifyDeviceAccessToken(device.token), approved.claims)).toBe(true);
  expect((await read(blank, inbox, device.token)).status).toBe(401);
  const phone = await mobileUser(w.stack.baseUrl);
  for (const origin of ["", "https://untrusted.invalid"]) {
    for (const [method, url] of [
      ["GET", "/api/auth/token"],
      ["GET", "/api/auth/get-session"],
      ["POST", "/api/auth/sign-out"],
    ] as const) {
      expect(
        (
          await phone.request(method, url, method === "POST" ? {} : undefined, {
            headers: { ...mobile, origin },
          })
        ).status,
      ).toBe(403);
    }
  }
  expect((await phone.request("GET", inbox)).status).toBe(200);
  expect((await phone.request("POST", "/api/auth/mobile/exchange", {})).status).toBe(404);
  const credential = await phone.token();
  const me = MeResponse.parse((await read(phone, "/api/v1/me", credential)).body);
  await w.su.query("update auth.session set expires_at=now()-interval '1 second' where id=$1", [
    me.sessionId,
  ]);
  expect((await read(phone, inbox, credential)).status).toBe(401);
  expect((await phone.request("GET", inbox)).status).toBe(401);
  expect((await phone.request("GET", "/api/auth/token")).status).not.toBe(200);
});
