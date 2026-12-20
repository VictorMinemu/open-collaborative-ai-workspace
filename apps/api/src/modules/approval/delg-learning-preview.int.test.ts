import { AdaptiveList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath, prepareLookup } from "../../testing-adaptive";
import { ok } from "../../testing-tool-approvals";

const setup = adaptiveFixture();
it("reports only consented operation facts, without disclosing personal review metrics or permitting early activation", async () => {
  const f = setup(),
    s = await prepareLookup(f);
  const url = `${adaptivePath}/review/rules`;
  const consent = await s.consent();
  const request = { ruleId: s.ruleId, revision: consent.revision, durationDays: 14 };
  const preview = `${adaptivePath}/activate/preview`;
  expect(AdaptiveList.parse(await ok(f.eve.request("GET", url))).items).toEqual([]);
  expect((await f.eve.request("POST", preview, request)).status).toBe(404);
  for (const other of [f.sam, f.marta, f.luis]) {
    expect((await other.request("GET", url)).status).not.toBe(200);
    expect((await other.request("POST", preview, request)).status).not.toBe(200);
  }
  const admin = AdaptiveList.parse(await ok(f.victor.request("GET", url)));
  expect(admin.items).toMatchObject([
    {
      state: "learning",
      evidence: { reason: "insufficient_cases", cases: 0, reviewers: 0, lowerBound: null },
      operation: "read_record",
      approvedBy: null,
    },
  ]);
  expect((await f.victor.request("POST", preview, request)).status).toBe(409);
  for (const durationDays of [0, 31])
    expect((await f.victor.request("POST", preview, { ...request, durationDays })).status).toBe(400);
  for (const hidden of [
    "ownerSession",
    "decisionMs",
    "authorityDigest",
    "partitionDigest",
    "credentials",
    s.dmId,
  ])
    expect(JSON.stringify(admin)).not.toContain(hidden);
  expect(
    (await f.su.query("select id from app.adaptive_reviews where rule_id=$1", [s.ruleId])).rowCount,
  ).toBe(0);
  expect(await f.stats()).toBe(0);
}, 120000);
