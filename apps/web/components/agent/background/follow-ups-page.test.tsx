import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { followChange } from "@/lib/follow-up-queries";
import { EvidenceLinks, evidenceHref } from "./evidence-links";
import { FollowUpDetail } from "./follow-up-detail";
import { FollowRows } from "./follow-ups-page";
import { followFixture } from "./test-follow-up";

vi.mock("next/navigation", () => ({ usePathname: () => "/agent" }));

it("splits the list by state and keeps an explicit route back on desktop and mobile", () => {
  const a = followFixture(),
    b = followFixture("stopped");
  const html = renderToStaticMarkup(<FollowRows items={[a, b]} />);
  for (const label of [
    "Open",
    "Closed",
    "Stopped",
    `/agent/${a.agentId}/follow-ups/${a.id}`,
    "Next reminder",
    "Next review",
  ])
    expect(html).toContain(label);
  expect(renderToStaticMarkup(<FollowRows items={[]} />)).toContain(
    "Keep track of something until it’s resolved.",
  );
});
it("keeps history, controls and evidence consistent with current authority", () => {
  const a = followFixture();
  const render = (view: typeof a) =>
    renderToStaticMarkup(<FollowUpDetail view={view} busy={false} decide={() => {}} edit={() => {}} />);
  for (const label of [
    "Review now",
    "Pause",
    "Edit",
    "Stop following",
    "Review evidence",
    "Recent checks",
    "Verified receipt",
    "Supplier updates",
    "Back to follow-ups",
  ])
    expect(render(a)).toContain(label);
  expect(render(a)).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Confirm the delivery<\/h2>/i);
  const lost = render({ ...a, source: null, sourceVersion: null, sourceLabel: null, sourceLink: null });
  expect(lost).toContain("Source unavailable");
  expect(lost).not.toMatch(/Verified receipt|Supplier updates|Review now|Review evidence|automations/);
  const ended = render({ ...a, status: "stopped" });
  expect(ended).not.toMatch(/Review now|Stop following|Resume|Review evidence|Edit/);
  expect(ended).toContain("Recent checks");
  expect(render({ ...a, status: "paused" })).toContain("Resume");
  expect(
    render({ ...a, status: "ready", criteria: a.criteria.map((c) => ({ ...c, outcome: "met" })) }),
  ).toContain("Confirm closure");
  expect(followChange(a, { action: "criterion", criterionId: a.criteria[0]!.id, met: true })).toMatchObject({
    expectedVersion: a.version,
    sourceVersion: a.sourceVersion,
  });
});
it("opens only typed, authorized evidence, never a caller-supplied destination", () => {
  const agentId = randomUUID(),
    messageId = randomUUID(),
    conversationId = randomUUID(),
    threadRootId = randomUUID();
  expect(
    evidenceHref(
      { kind: "message", messageId, conversationId, conversationKind: "channel", threadRootId },
      agentId,
    ),
  ).toBe(`/chat/${conversationId}?thread=${threadRootId}&m=${messageId}`);
  expect(evidenceHref({ kind: "automation", id: "https://example.invalid" }, agentId)).toBeNull();
  expect(evidenceHref({ kind: "file", id: messageId, root: "saved" }, agentId)).toContain("/files/saved");
  const html = renderToStaticMarkup(
    <EvidenceLinks
      agentId={agentId}
      evidence={[
        {
          label: "Read source",
          link: { kind: "web", id: messageId, sourceId: "S1", quote: "Verified line" },
        },
      ]}
    />,
  );
  expect(html).toContain("Verified line");
  expect(html).not.toContain("http");
});
