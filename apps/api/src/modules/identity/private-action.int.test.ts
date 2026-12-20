import { randomUUID } from "node:crypto";
import type { PrivateAction } from "@ocw/contracts";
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
