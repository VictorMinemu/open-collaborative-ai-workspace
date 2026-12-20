import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppReview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { sameReview } from "./mini-app-approval";
import { ReleaseImpact, ReleaseRows, ReviewSubmit } from "./release-history";

const digest = "8".repeat(64);
const scope = { appId: randomUUID(), releaseId: randomUUID(), generation: 2, digest };
const review: MiniAppReview = {
  appId: scope.appId,
  previewId: randomUUID(),
  approvalId: null,
  versionId: randomUUID(),
  requestedBy: randomUUID(),
  expiresAt: "2027-01-01T00:00:00Z",
  status: "preview",
  base: scope,
  digest,
  sourceHash: digest,
  bindingHash: digest,
  schemaHash: digest,
  before: inspectionExample.manifest,
  after: inspectionExample.manifest,
  impact: {
    kind: "migration",
    changes: [
      { kind: "changed", collectionId: inspectionExample.manifest.collections[0]!.id, field: "report" },
    ],
    affected: 7,
    retained: 5,
    rejected: 1,
    reversible: false,
  },
  request: { kind: "release", versionId: randomUUID(), transforms: [] },
  canDecide: false,
  dataRevision: 10,
  audienceRevision: 3,
};
it("shows a trusted exact comparison with no source execution or decision on rejected input", () => {
  const html = renderToStaticMarkup(
    <>
      <ReleaseImpact review={review} />
      <ReviewSubmit review={review} busy={false} onRequest={() => {}} />
    </>,
  );
  for (const text of [
    "Before",
    "After",
    "Changed",
    "Pre-report",
    "Affected",
    "Retained",
    "Rejected",
    digest,
    "Resolve the rejected records before requesting review.",
    "Request review",
    "disabled",
  ])
    expect(html).toContain(text);
  for (const text of ["iframe", "West annex", "Approve release", "Approve migration"])
    expect(html).not.toContain(text);
});

it("offers one explicit known-good release recovery and never opens a frame", () => {
  const old = { ...scope, generation: 1, releaseId: randomUUID() };
  const row = { versionId: review.versionId, publishedAt: "2026-12-01T00:00:00Z" };
  const html = renderToStaticMarkup(
    <ReleaseRows
      releases={[
        { ...row, scope, number: 2, active: true, recoverable: false },
        { ...row, scope: old, number: 1, active: false, recoverable: true },
      ]}
      onRecover={() => {}}
    />,
  );
  expect(html.match(/Review recovery/g)).toHaveLength(1);
  expect(html).toContain("Current");
  expect(html).not.toContain("iframe");
});

it("joins a redacted human quorum detail only to its exact inspected app request", () => {
  const id = randomUUID();
  const pending = { ...review, approvalId: id, status: "pending" as const };
  const detail = {
    id,
    kind: "mini_app.migration",
    mode: "server_apply",
    status: "pending",
    headline: {
      title: "Review migration",
      requester: "A member",
      context: null,
      tags: [],
      miniAppReview: { appId: review.appId, previewId: review.previewId },
    },
    quorum: {
      required: 2,
      completed: 0,
      groups: [{ required: 2, completed: 0 }],
      state: "pending",
      ownDecision: null,
      canDecide: true,
      amount: null,
    },
    requestedBy: { agentId: null, userId: null, displayName: "Action request" },
  } satisfies Parameters<typeof sameReview>[0];
  expect(sameReview(detail, pending)).toBe(true);
  for (const change of [
    { appId: randomUUID() },
    { approvalId: randomUUID() },
    { previewId: randomUUID() },
    { status: "stale" as const },
  ])
    expect(sameReview(detail, { ...pending, ...change })).toBe(false);
  const { quorum: _missing, ...unbound } = detail;
  expect(sameReview(unbound, pending)).toBe(false);
  for (const requester of [{ userId: randomUUID() }, { agentId: randomUUID() }])
    expect(sameReview({ ...detail, requestedBy: { ...detail.requestedBy, ...requester } }, pending)).toBe(
      false,
    );
});
