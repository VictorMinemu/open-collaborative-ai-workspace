import { expect, it } from "vitest";
import {
  enableLinks,
  policy,
  policyPath,
  policyProof,
  publicBase,
  publicFixture,
  publicSite,
} from "../../testing-public-files";
import { ok } from "../../testing-tool-approvals";

const get = publicFixture();
it("requires a current direct administrator, an exact protected change and a fresh revision", async () => {
  const f = get();
  const permissions = "/api/v1/me/permissions";
  expect(await ok(f.victor.request("GET", permissions))).toMatchObject({ publicFileAdmin: true });
  expect(await ok(f.sam.request("GET", permissions))).not.toHaveProperty("publicFileAdmin");
  expect(await policy(f)).toEqual({
    enabled: false,
    configured: true,
    maxHours: 24,
    revision: 1,
    origin: publicSite,
  });
  const change = { enabled: true, maxHours: 72, revision: 1 } as const;
  for (const client of [f.sam, f.alex]) {
    expect((await client.request("GET", policyPath)).status).toBe(403);
    expect((await client.request("PUT", policyPath, change)).status).toBe(403);
  }
  expect((await f.victor.request("PUT", policyPath, change)).status).toBe(403);
  const proof = await policyProof(f, change);
  expect((await f.victor.request("PUT", policyPath, { ...change, maxHours: 73 }, proof)).status).toBe(403);
  expect((await policy(f)).enabled).toBe(false);
  const first = await policyProof(f, change),
    second = await policyProof(f, change);
  const updates = await Promise.all(
    [first, second].map((opts) => f.victor.request("PUT", policyPath, change, opts)),
  );
  expect(updates.map((row) => row.status).sort()).toEqual([200, 409]);
  expect(await policy(f)).toMatchObject({ enabled: true, revision: 2, maxHours: 72 });
  expect((await f.victor.request("PUT", policyPath, change, first)).status).toBe(409);
  expect((await ok(f.eve.request("GET", policyPath))).enabled).toBe(false);
  expect(await ok(f.victor.request("PUT", policyPath, { enabled: false, revision: 2 }))).toMatchObject({
    enabled: false,
    revision: 3,
  });
  expect((await f.sam.request("POST", `${publicBase}/preview`, {})).status).toBe(400);
  expect(await enableLinks(f)).toMatchObject({ enabled: true, revision: 4, maxHours: 24 });
  const roleChange = await f.victor.request("PATCH", `/api/v1/members/${f.samId}/role`, { role: "lead" });
  expect(roleChange.status).toBe(200);
  expect(await ok(f.sam.request("GET", permissions))).not.toHaveProperty("publicFileAdmin");
  expect((await f.sam.request("GET", policyPath)).status).toBe(403);
  expect((await f.sam.request("PUT", policyPath, { enabled: false, revision: 4 })).status).toBe(403);
}, 120000);
