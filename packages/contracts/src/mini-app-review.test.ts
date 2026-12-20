import { expect, it } from "vitest";
import { inspectionExample } from "./mini-app-examples";
import { MiniAppDraftRequest, MiniAppReviewRequest, MiniAppTransform } from "./mini-app-review";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
it("pins one input and one preview without user-selected authority or executable migrations", () => {
  const input = { requestId: id, ...inspectionExample };
  expect(MiniAppDraftRequest.safeParse(input).success).toBe(true);
  expect(
    MiniAppDraftRequest.safeParse({ requestId: id, manifest: input.manifest, attachmentId: id }).success,
  ).toBe(true);
  for (const patch of [
    { attachmentId: id },
    { userId: id },
    { url: "https://outside.test" },
    { source: "" },
    { appId: id },
  ])
    expect(MiniAppDraftRequest.safeParse({ ...input, ...patch }).success).toBe(false);
  expect(MiniAppReviewRequest.parse({ previewId: id })).toEqual({ previewId: id });
  expect(MiniAppReviewRequest.safeParse({ previewId: id, scope: "always" }).success).toBe(false);
  expect(MiniAppTransform.safeParse({ kind: "rename", collectionId: id, from: "a", to: "b" }).success).toBe(
    true,
  );
  expect(MiniAppTransform.safeParse({ kind: "script", code: "x" }).success).toBe(false);
});
