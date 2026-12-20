import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MissionProgress } from "./mission-progress";
import { missionFixture } from "./test-mission";

it("keeps a partial checklist and checked evidence after a deadline, exhaustion, Stop or changed source", () => {
  const v = missionFixture(true);
  const render = (view: typeof v) =>
    renderToStaticMarkup(<MissionProgress view={view} now={Date.parse(view.startedAt!) + 600000} />);
  for (const label of [
    "2 of 3 criteria met",
    "Mission progress",
    "Verified manifest",
    "37 turns remaining",
    "Elapsed 10 min",
    "Unresolved",
    "Confirm delivery",
    "Current step",
  ])
    expect(render(v)).toContain(label);
  for (const outcome of ["budget_turns", "budget_time", "stopped_by_person", "error"] as const) {
    const html = render({ ...v, outcome, taskStatus: "stopped", finishedAt: "2026-12-13T10:03:00.000Z" });
    expect(html).toContain("Elapsed 3 min");
    expect(html).not.toContain("Mission complete");
    expect(html).toContain("Unresolved");
  }
  const changed = render({
    ...v,
    taskStatus: "done",
    outcome: "done",
    criteria: v.criteria.map((c) => ({ ...c, outcome: "changed", evidence: [] })),
  });
  expect(changed).toContain("Evidence changed");
  expect(changed).not.toMatch(/Verified manifest|Mission complete/);
  expect(
    render({
      ...v,
      taskStatus: "done",
      outcome: "done",
      criteria: v.criteria.map((c) => ({ ...c, outcome: "met", evidence: v.criteria[0]!.evidence })),
    }),
  ).toContain("Mission complete");
});
it("keeps another reader inside the authorized card without offering owner controls or a private link", () => {
  const view = { ...missionFixture(true), requester: false };
  const html = renderToStaticMarkup(<MissionProgress compact view={view} />);
  expect(html).toContain("View mission");
  expect(html).not.toMatch(/Accept mission|Edit plan|\/missions\/|<button/);
});
