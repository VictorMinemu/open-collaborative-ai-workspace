import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { followChange, followProblem, saveTerms } from "@/lib/follow-up-queries";
import { SourceChooser } from "./follow-up-editor";
import { FollowUpReview } from "./follow-up-review";
import { followFixture } from "./test-follow-up";

it("keeps Source in keyboard order without offering stale choices during a lookup", () => {
  const id = randomUUID();
  for (const loading of [true, false]) {
    const html = renderToStaticMarkup(
      <SourceChooser source={{ kind: "mail", id }} onChange={() => {}} data={null} loading={loading} />,
    );
    expect(html).toContain(loading ? "Loading sources…" : "Sources unavailable.");
    expect(html).toContain('aria-disabled="true"');
    expect(html).toMatch(/<select(?![^>]* disabled)[^>]*>/);
    expect(html).not.toContain('tabindex="-1"');
    expect(html.match(/<option/g)).toHaveLength(1);
    expect(html).not.toContain(id);
    expect(html).not.toContain("/bots/automations");
  }
});

it("offers authorized stable sources and only authorized setup, without account fields", () => {
  const source = { kind: "date" as const, date: "2026-12-30" };
  const items = (["mail", "webhook", "board"] as const).map((kind) => ({
    id: randomUUID(),
    kind,
    label: `Allowed ${kind}`,
  }));
  const render = (enabled: boolean) =>
    renderToStaticMarkup(
      <SourceChooser
        source={source}
        onChange={() => {}}
        data={{ items, nextCursor: null, canSetUpFeed: enabled }}
      />,
    );
  for (const label of ["Date", "Allowed mail", "Allowed webhook", "Allowed board", "2026-12-30"])
    expect(render(true)).toContain(label);
  expect(render(true)).not.toMatch(/secret|password|token|credential|api key/i);
  expect(render(false)).not.toContain("/bots/automations");
  expect(render(true)).toContain("/bots/automations");
});

it("requires a reviewed revision for activation and preserves independent clocks", () => {
  const draft = followFixture("draft");
  const html = renderToStaticMarkup(<FollowUpReview view={draft} />);
  for (const label of [
    "Supplier updates",
    "Confirm the delivery",
    "Receipt matches the order",
    "2 days",
    "7 days",
    "America/Bogota",
    "Next review",
    "Next reminder",
    "approval",
    "Pulse",
  ])
    expect(html).toContain(label);
  expect(followChange(draft, { action: "confirm" })).toMatchObject({
    action: "confirm",
    actionHash: draft.actionHash,
    expectedVersion: 4,
  });
  expect(() => followChange({ ...draft, source: null }, { action: "confirm" })).toThrow();
  const terms = { ...draft.terms, source: draft.source! };
  expect(() => saveTerms({ ...terms, reviewDays: 0 }, draft)).toThrow();
  expect(() => saveTerms({ ...terms, reminderDays: null }, draft)).toThrow();
  const first = saveTerms(terms, draft);
  expect(saveTerms(terms, draft, first)).toEqual(first);
  expect(saveTerms({ ...terms, reviewDays: 3 }, draft, first).requestId).not.toBe(first.requestId);
  expect(followProblem(409)).toContain("changed");
  expect(followProblem(403)).toContain("unavailable");
});
