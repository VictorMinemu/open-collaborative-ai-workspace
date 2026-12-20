import {
  ApprovalDetail,
  ApprovalSummary,
  MiniAppDraft,
  type MiniAppImpactRequest,
  MiniAppReview,
  type MiniAppTransform,
} from "@ocw/contracts";
import type { TestClient } from "../../testing";
import { ok, type SkillsStack } from "../../testing-skills";
import { releaseAt } from "./access";
import { fixtureContext, privateInput } from "./fixtures";

export const appRoute = (id: string) => "/api/v1/mini-apps/" + id;
export const reviewRoute = (r: MiniAppReview) => appRoute(r.appId) + "/reviews/" + r.previewId;
export const approvalRoute = (r: MiniAppReview) => "/api/v1/approvals/" + r.approvalId;
export const impactAs = async (client: TestClient, appId: string, request: MiniAppImpactRequest) =>
  MiniAppReview.parse(await ok(client.request("POST", appRoute(appId) + "/impact", request)));
export const requestAs = async (client: TestClient, view: MiniAppReview) =>
  MiniAppReview.parse(
    await ok(client.request("POST", appRoute(view.appId) + "/reviews", { previewId: view.previewId })),
  );
export const draftAs = async (client: TestClient, input: unknown = privateInput()) =>
  MiniAppDraft.parse(await ok(client.request("POST", "/api/v1/mini-apps/drafts", input)));
export async function proposeAs(
  client: TestClient,
  input: unknown = privateInput(),
  transforms: MiniAppTransform[] = [],
) {
  const draft = await draftAs(client, input);
  const impact = await impactAs(client, draft.appId, {
    kind: "release",
    versionId: draft.versionId,
    transforms,
  });
  return requestAs(client, impact);
}
export async function inspectAs(client: TestClient, review: MiniAppReview) {
  const inspected = MiniAppReview.parse(await ok(client.request("GET", reviewRoute(review))));
  const approval = ApprovalDetail.parse(await ok(client.request("GET", approvalRoute(review))));
  return { inspected, approval };
}
export const voteAs = (
  client: TestClient,
  review: MiniAppReview,
  actionHash: string,
  outcome: "approved" | "denied" = "approved",
) => client.request("POST", approvalRoute(review) + "/decision", { actionHash, outcome });
export async function decideAs(
  client: TestClient,
  review: MiniAppReview,
  outcome: "approved" | "denied" = "approved",
) {
  const { approval } = await inspectAs(client, review);
  return ApprovalSummary.parse(await ok(voteAs(client, review, approval.actionHash, outcome)));
}
export async function adminFixture(s: SkillsStack, userId = s.miaId) {
  await s.su.query("update app.org_members set role='admin' where organization_id=$1 and user_id=$2", [
    s.orgA,
    userId,
  ]);
}
export async function currentRelease(s: Pick<SkillsStack, "orgA" | "samId" | "stack">, appId: string) {
  const result = await fixtureContext(s).core.db.withTenant(
    { organizationId: s.orgA, userId: s.samId },
    (tx) => releaseAt(tx, appId),
  );
  if (!result) throw new Error("Expected an active release");
  return result;
}
