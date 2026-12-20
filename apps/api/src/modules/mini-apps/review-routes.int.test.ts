import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { miniAppStack } from "./fixtures";
import { appRoute, decideAs, draftAs, impactAs, requestAs, reviewRoute } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("validates the requester, exact scope and immutable preview and returns one approval on retry", async () => {
  const draft = await draftAs(s.ana);
  const base = appRoute(draft.appId);
  const input = { kind: "release" as const, versionId: draft.versionId, transforms: [] };
  await fails(s.ana.request("POST", base + "/impact", { ...input, requestedBy: s.samId }), 400);
  await fails(s.ana.request("POST", appRoute(randomUUID()) + "/impact", input), 404);
  await fails(s.mia.request("POST", base + "/impact", input), 404);
  const preview = await impactAs(s.ana, draft.appId, input);
  await fails(s.sam.request("POST", base + "/reviews", { previewId: preview.previewId }), 404);
  await fails(
    s.ana.request("POST", base + "/reviews", { previewId: preview.previewId, approvalId: randomUUID() }),
    400,
  );
  const [a, b] = await Promise.all([requestAs(s.ana, preview), requestAs(s.ana, preview)]);
  expect(a.approvalId).toBeTruthy();
  expect(a).toEqual(b);
  const assigned = await ok(s.sam.request("GET", reviewRoute(a)));
  expect(assigned.canDecide).toBe(true);
  expect((await ok(s.sam.request("GET", "/api/v1/mini-apps/drafts/" + draft.versionId))).digest).toBe(
    draft.digest,
  );
  await fails(s.leo.request("GET", reviewRoute(a)), 404);
  await fails(s.ana.request("POST", reviewRoute({ ...a, appId: randomUUID() }) + "/withdraw", {}), 404);
  expect((await decideAs(s.sam, a)).status).toBe("applied");
  await fails(s.ana.request("POST", reviewRoute(a) + "/withdraw", {}), 409);
});
