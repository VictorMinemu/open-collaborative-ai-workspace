import { expect } from "@playwright/test";
import { ApprovalList, ApprovalSummary } from "../../packages/contracts/src/approvals";
import type { MiniAppReview } from "../../packages/contracts/src/mini-app-review";
import { ToolApprovalPolicy } from "../../packages/contracts/src/tool-approvals";
import { BASE_URL } from "./actors";
import { apiBody, type MemberSession, requestAs } from "./mini-apps";

export async function requireTwoPublishers(
  admin: MemberSession,
  second: MemberSession,
  operation: "migration" | "publish" | "public" | "recovery",
) {
  const path = "/api/v1/tool-approval-policies";
  const policy = ToolApprovalPolicy.parse(
    await apiBody(admin, "POST", path, {
      scopeUnitId: null,
      toolPattern: "mini_app." + operation,
      mode: "always",
      approverKind: "admins",
      quorum: {
        version: 1,
        groups: [{ seats: 2, selectors: [admin, second].map(({ userId }) => ({ kind: "user", userId })) }],
      },
    }),
  );
  return async () => {
    const r = await requestAs(admin, "DELETE", path + "/" + policy.id + "?expectedVersion=" + policy.version);
    expect(r.status()).toBe(204);
  };
}

export async function showReview(actor: MemberSession, review: MiniAppReview) {
  if (!review.approvalId) throw new Error("Missing approval.");
  const path = "/approvals/" + review.approvalId;
  const inbox = actor.page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/v1/approvals" &&
      url.searchParams.get("role") === "decider" &&
      url.searchParams.get("kinds")?.includes("mini_app.") === true
    );
  });
  await actor.page.goto(BASE_URL + path);
  const result = await inbox;
  expect(result.status()).toBe(200);
  const list = ApprovalList.parse(await result.json());
  expect(list.items.some((item) => item.id === review.approvalId)).toBe(true);
  await expect(actor.page.getByText("Couldn't load approvals.", { exact: true })).toHaveCount(0);
  const ui = actor.page.getByRole("region", { name: "Review request" });
  await expect(ui).toBeVisible({ timeout: 20_000 });
  await expect(
    ui.getByRole("region", { name: review.impact.kind === "public" ? "Public preview" : "Release impact" }),
  ).toBeVisible();
  if (review.impact.kind !== "public") await expect(ui).toContainText(review.digest.slice(0, 12));
  return ui;
}

export async function vote(
  actor: MemberSession,
  review: MiniAppReview,
  button: "Reject" | "Approve migration" | "Approve release" | "Approve recovery" | "Approve public access",
  status: "denied" | "pending" | "applied" | "stale",
) {
  const page = actor.page;
  const response = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && r.url().endsWith("/approvals/" + review.approvalId + "/decision"),
  );
  await page.getByRole("button", { name: button, exact: true }).click();
  const r = await response;
  if (status === "stale") {
    expect(r.status()).toBe(409);
    await expect(
      page.getByText("The data changed after this preview.", { exact: true }).first(),
    ).toBeVisible();
  } else {
    expect(r.status()).toBe(200);
    const reply = ApprovalSummary.parse(await r.json());
    expect(reply.status).toBe(status);
    return reply;
  }
}
