import { randomUUID } from "node:crypto";
import { inspectionBoardExample, inspectionExample, type MiniAppDraft, miniAppSample } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DraftDetails, DraftSource, privateDraftSample, ReviewUnavailable } from "./private-review";

const digest = "b".repeat(64);
const draft: MiniAppDraft = {
  appId: randomUUID(),
  versionId: randomUUID(),
  authorId: randomUUID(),
  manifest: inspectionExample.manifest,
  title: inspectionExample.manifest.title,
  state: "private",
  canDiscard: true,
  canRequest: true,
  submittedAt: "2026-12-01T12:00:00Z",
  digest,
  base: null,
  view: miniAppSample(0).view,
  sourceHash: digest,
  bindingHash: digest,
  schemaHash: digest,
  provenance: "outside_content",
};
it("renders the exact digest and requested capabilities, never the live page or a public action", () => {
  const html = renderToStaticMarkup(<DraftDetails draft={draft} />);
  expect(html).toContain(digest);
  expect(html).toContain("Private preview · Sample data");
  expect(html).toContain("Only you");
  expect(html).toContain("Read");
  expect(html).not.toMatch(/<iframe|Approve release|Manage access|Activate link/);
  expect(renderToStaticMarkup(<DraftDetails draft={{ ...draft, canRequest: false }} />)).toContain(
    "The data changed after this preview.",
  );
  expect(renderToStaticMarkup(<DraftDetails draft={{ ...draft, state: "rejected" }} />)).toContain(
    "Rejected",
  );
});
it("keeps the download separate from selectable, escaped source and inaccessible states", () => {
  const html = renderToStaticMarkup(
    <DraftSource source="<h1>Not markup</h1>" href="/api/v1/mini-apps/drafts/id/source" />,
  );
  expect(html).toContain("&lt;h1&gt;");
  expect(html).toContain("Download source");
  expect(html).not.toContain("<h1>");
  for (const reason of ["setup", "unavailable", "unsupported", "empty"] as const) {
    const text = renderToStaticMarkup(<ReviewUnavailable reason={reason} />);
    expect(text).not.toMatch(/<iframe|Download source|Review changes/);
  }
});

it("previews a matching board with the reviewed synthetic rows and no live binding", () => {
  const channelId = randomUUID(),
    templateId = randomUUID();
  const { manifest } = inspectionBoardExample(channelId, templateId);
  const sample = privateDraftSample({ ...draft, manifest });
  expect(sample.pages.visits?.rows[0]?.values.site).toBe("Garden centre");
  expect(sample.pages.notes?.rows[0]?.values.note).toContain("floor plan");
  expect(JSON.stringify(sample)).not.toContain(channelId);
  expect(JSON.stringify(sample)).not.toContain(templateId);
  const changed = structuredClone(manifest);
  changed.collections[0]!.fields[0]!.id = "other_site";
  expect(privateDraftSample({ ...draft, manifest: changed }).pages.visits).toBeUndefined();
});
