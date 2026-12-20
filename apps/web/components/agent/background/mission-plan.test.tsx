import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { missionDecision, missionProblem, missionRequest } from "@/lib/mission-queries";
import { MissionReview, missionPlanIssue } from "./mission-plan";
import { missionFixture } from "./test-mission";

it("validates 3–5 distinct terms and binds a retry to the exact plan, thread and revision", () => {
  const v = missionFixture();
  for (const n of [2, 3, 5, 6]) {
    const plan = {
      ...v.plan,
      criteria: Array.from({ length: n }, (_, i) => ({ id: randomUUID(), label: `Receipt ${i}` })),
    };
    expect(missionPlanIssue(plan)).toBe(n === 2 || n === 6 ? "Choose 3 to 5 acceptance criteria." : "");
  }
  const plan = { ...v.plan, criteria: v.plan.criteria.map((c) => ({ ...c, label: "Repeat" })) };
  expect(missionPlanIssue(plan)).toMatch(/distinct/);
  const create = missionRequest(v.plan, { conversationId: v.conversationId, rootMessageId: v.rootMessageId });
  expect(create).toMatchObject({ conversationId: v.conversationId, rootMessageId: v.rootMessageId });
  const request = missionDecision(v, "accept");
  expect(request).toMatchObject({ actionHash: v.actionHash, expectedVersion: 1 });
  expect(missionDecision(v, "accept", request)).toEqual(request);
  expect(missionDecision(v, "decline", request).requestId).not.toBe(request.requestId);
  expect(() => missionDecision({ ...v, canDecide: false }, "accept")).toThrow();
  expect(missionProblem(409, "task_active")).toMatch(/already/);
  expect(missionProblem(409, "mission_changed")).toMatch(/changed/);
});
it("shows the human all terms before acceptance, keeps edits on conflicts and guards an occupied thread", () => {
  const v = missionFixture();
  const render = (view: typeof v) =>
    renderToStaticMarkup(<MissionReview view={view} busy={false} decide={() => {}} edit={() => {}} />);
  for (const label of [
    "Scout",
    "Verify supplier release",
    "Three people",
    "Manifest is current",
    "Read manifest",
    "Check receipt",
    "40 turns",
    "8 hours",
    "You’ll still review actions that need approval.",
    "Accept mission",
    "Edit plan",
    "Decline",
  ])
    expect(render(v)).toContain(label);
  expect(render(v)).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Verify supplier release<\/h2>/i);
  expect(render({ ...v, occupied: true })).toMatch(/already has an active task/);
  expect(render({ ...v, canDecide: false })).not.toContain("Accept mission");
  expect(render(missionFixture(true))).not.toMatch(/Edit plan|Accept mission|Decline/);
});
