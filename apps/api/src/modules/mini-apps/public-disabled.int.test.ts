import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-skills";
import { miniAppStack } from "./fixtures";
import { publicExample, publicPath } from "./public-fixtures";
import { appRoute } from "./review-fixtures";

let other: Awaited<ReturnType<typeof miniAppStack>>;
beforeAll(async () => {
  other = await miniAppStack();
});
afterAll(async () => other?.stop());
it("cannot stage public exposure on a disabled installation", async () => {
  const { appId, request } = await publicExample(other);
  const result = await other.sam.request("POST", appRoute(appId) + "/impact", request);
  expect(result.status).not.toBe(200);
  const detail = await ok(other.sam.request("GET", appRoute(appId)));
  expect(detail.publicAccess).toEqual({ enabled: false, links: [], approved: [], collections: [] });
  expect(
    (
      await other.sam.request("POST", publicPath(appId) + "/activate", {
        scope: request.scope,
        previewId: randomUUID(),
      })
    ).status,
  ).not.toBe(200);
});
