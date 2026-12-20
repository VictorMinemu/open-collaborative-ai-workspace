import { randomUUID } from "node:crypto";
import type { MiniAppDetails } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MiniAppShareDialog, RecipientPicker, RightsEditor } from "./mini-app-share-dialog";

it("distinguishes duplicate teams, uses current account cues, and exposes no raw recipient entry", () => {
  const team = { kind: "team" as const, id: randomUUID(), label: "Support", cue: "North", memberCount: 3 };
  const other = { ...team, id: randomUUID(), cue: "South" };
  const org = {
    kind: "organization" as const,
    id: randomUUID(),
    label: "Workspace",
    cue: "All eligible members",
  };
  const person = { kind: "person" as const, id: randomUUID(), label: "Sam", cue: "sam@example.test" };
  const html = renderToStaticMarkup(
    <RecipientPicker targets={[team, other, org, person]} selected={team} select={() => {}} />,
  );
  for (const word of ["Support", "North", "South", "All eligible members", "sam@example.test", "team-picker"])
    expect(html).toContain(word);
  expect(html).not.toContain("Enter ID");
});

it("separates recipient access from write or export on a form and omits unknown sources", () => {
  const collection = {
    id: randomUUID(),
    label: "Contact requests",
    recipient: true,
    writable: false,
    exportable: false,
  };
  const html = renderToStaticMarkup(
    <RightsEditor collections={[collection]} rights={[]} change={() => {}} />,
  );
  expect(html).toContain("Receive submissions");
  expect(html).not.toMatch(/Export CSV|Edit records|Private board|Revoke link/);
});

it("shows a successful access change only on the matching refreshed, authorized revision", () => {
  const releaseId = randomUUID();
  const details: MiniAppDetails = {
    summary: {
      title: "Inspection planner",
      scope: { appId: randomUUID(), releaseId, digest: "e".repeat(64), generation: 1 },
      kind: "page",
      audience: "management",
      number: 1,
      active: true,
      canShare: true,
      canPublish: true,
      audienceRevision: 17,
    },
    versionId: randomUUID(),
    publishedAt: new Date().toISOString(),
    active: true,
    canOpen: false,
    grants: [],
    collections: [],
  };
  const summary = {
    releaseId,
    view: { audienceRevision: 17, affected: 2, retained: 1, effective: [], collections: [] },
    target: "Facilities reviewers",
    removing: true,
  };
  const render = (data: MiniAppDetails) =>
    renderToStaticMarkup(<MiniAppShareDialog data={data} summary={summary} setSummary={() => {}} />);
  const success = render(details);
  expect(success).toContain("Access updated");
  expect(success).toMatch(/<summary[^>]*>Review access change<\/summary>/);
  expect(success).not.toMatch(/<summary[^>]*>\s*<output/);
  expect(success).toContain(summary.target);
  expect(success).toContain("1 person keeps access through another grant.");
  const { scope } = details.summary;
  for (const stale of [
    { ...details, grants: undefined },
    { ...details, active: false },
    { ...details, summary: { ...details.summary, canShare: false } },
    { ...details, summary: { ...details.summary, audienceRevision: 16 } },
    { ...details, summary: { ...details.summary, audienceRevision: 18 } },
    { ...details, summary: { ...details.summary, scope: { ...scope, releaseId: randomUUID() } } },
  ])
    expect(render(stale)).not.toMatch(/Access updated|Facilities reviewers/);
});
