import { randomUUID } from "node:crypto";
import {
  contactExample,
  inspectionExample,
  type MiniAppImpactRequest,
  type MiniAppReview,
  sampleVisit,
} from "@ocw/contracts";
import { type SkillsStack, startSkillsStack } from "../../testing-skills";
import { grantFixture, seedDocument } from "./fixtures";
import {
  adminFixture,
  appRoute,
  currentRelease,
  decideAs,
  impactAs,
  proposeAs,
  requestAs,
} from "./review-fixtures";

export const publicOrigin = "http://public.localhost:4999";
export const viewerOrigin = "http://viewer.localhost:4999";
export function publicStack() {
  return startSkillsStack({
    storage: true,
    env: {
      OCW_APP_PUBLIC_ORIGIN: publicOrigin,
      OCW_APP_PUBLIC_ENABLED: "on",
      OCW_APP_VIEWER_ORIGIN: viewerOrigin,
    },
  });
}
export const publicPath = (id: string) => appRoute(id) + "/public";
export async function publicExample(s: SkillsStack, form = false) {
  const example = form ? contactExample : inspectionExample;
  const approval = await proposeAs(s.ana, { ...example, requestId: randomUUID() });
  if ((await decideAs(s.sam, approval)).status !== "applied") throw new Error("Release was not approved");
  await adminFixture(s);
  const { appId } = approval;
  const { scope } = await currentRelease(s, appId);
  const c = example.manifest.collections[0]!;
  const collectionId = c.id;
  const grant = await grantFixture(
    s,
    appId,
    form ? { kind: "person", id: s.anaId } : { kind: "organization", id: s.orgA },
    [c],
    { write: false, export: false },
  );
  const id = form
    ? null
    : await seedDocument(s, appId, collectionId, s.anaId, {
        ...sampleVisit,
        report: "UNSELECTED-PRE-REPORT",
      });
  if (!form)
    await seedDocument(s, appId, collectionId, s.anaId, { ...sampleVisit, site: "PRIVATE-SECOND-ROW" });
  const request: Extract<MiniAppImpactRequest, { kind: "public" }> = {
    kind: "public",
    scope,
    proposal: id
      ? { mode: "read", collectionId, fields: ["site", "due"], rows: [id], days: 2 }
      : { mode: "submit", collectionId, fields: ["message"], days: 7 },
  };
  return { scope, appId, grant, collectionId, id, request };
}
export async function approvePublic(s: SkillsStack, form = false) {
  const example = await publicExample(s, form);
  const preview = await impactAs(s.sam, example.appId, example.request);
  const review = await requestAs(s.sam, preview);
  if ((await decideAs(s.mia, review)).status !== "applied") throw new Error("Public review was not approved");
  return { ...example, review };
}
export const activation = (review: MiniAppReview) => ({ previewId: review.previewId, scope: review.base });
export function activateAs(s: SkillsStack, review: MiniAppReview) {
  return s.sam.request("POST", publicPath(review.appId) + "/activate", activation(review));
}

import { MiniAppLinkReveal } from "@ocw/contracts";
import { ok } from "../../testing-skills";

export async function activePublic(s: SkillsStack, form = false) {
  const approved = await approvePublic(s, form);
  const reveal = MiniAppLinkReveal.parse(await ok(activateAs(s, approved.review)));
  const handle = new URL(reveal.url).hash.slice(1);
  return {
    ...approved,
    handle,
    link: reveal.link,
    control: { scope: approved.scope, linkId: reveal.link.id, revision: reveal.link.revision },
  };
}
