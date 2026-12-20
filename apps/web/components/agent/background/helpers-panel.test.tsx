import { randomUUID } from "node:crypto";
import type { HelperView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HelpersPanel } from "./helpers-panel";
import { missionFixture } from "./test-mission";

const taskId = randomUUID(),
  approvalId = randomUUID(),
  m = missionFixture(true);
const row: HelperView = {
  id: randomUUID(),
  slot: 1,
  name: "Dispatch",
  assignment: "Check <document> number",
  status: "running",
  updatedAt: "2026-10-12T10:14:00Z",
  canStop: true,
  approvalId: null,
  claims: [],
};
const rest: HelperView[] = [
  { ...row, id: randomUUID(), name: "Price", slot: 2, status: "approval", approvalId },
  {
    ...row,
    id: randomUUID(),
    name: "Date",
    slot: 3,
    status: "complete",
    claims: [{ text: "Counted 50", evidence: m.criteria[0]!.evidence }],
    canStop: false,
  },
  {
    ...row,
    id: randomUUID(),
    name: "Cost",
    slot: 4,
    status: "interrupted",
    assignment: null,
    claims: [{ text: null, evidence: [] }],
    canStop: false,
  },
  { ...row, id: randomUUID(), name: "Owner", slot: 5, status: "stopped", canStop: false },
];
it("renders checked facts and separate accessible controls for each active helper, without raw markup", () => {
  const html = renderToStaticMarkup(
    <HelpersPanel taskId={taskId} agentId={m.agentId} helpers={[row, ...rest]} unavailable="limit" />,
  );
  for (const text of [
    "Helpers",
    "5 of 5",
    "Running",
    "Stop Dispatch",
    "Stop Price",
    "Waiting for approval",
    `/approvals/${approvalId}`,
    "Counted 50",
    "Verified manifest",
    "Source unavailable",
    "Interrupted",
    "Stopped",
    "Check &lt;document&gt;",
  ])
    expect(html).toContain(text);
  expect(html).toMatch(/<h4[^>]*tabindex="-1"[^>]*>Helpers<\/h4>/i);
  expect(html).not.toMatch(/Stop Date|Stop Owner|Stop Cost|<document>|<script|rawUrl/);
});
it.each([
  ["unsupported", "does not support"],
  ["limit", "limit"],
  ["name_conflict", "already"],
  ["stopped", "This task has stopped."],
] as const)("shows the fixed %s state in the task card", (unavailable, text) => {
  const html = renderToStaticMarkup(
    <HelpersPanel
      taskId={taskId}
      agentId={m.agentId}
      helpers={[{ ...row, assignment: null, canStop: false }]}
      unavailable={unavailable}
    />,
  );
  expect(html).toContain(text);
  expect(html).not.toContain("Stop Dispatch");
  expect(html).not.toContain("document");
});
it("uses one unavailable marker for repeated hidden claims without disclosing the count", () => {
  const hidden = { text: null, evidence: [] };
  const html = renderToStaticMarkup(
    <HelpersPanel
      taskId={taskId}
      agentId={m.agentId}
      helpers={[{ ...row, claims: [hidden, hidden] }]}
      unavailable={null}
    />,
  );
  expect(html.match(/Source unavailable/g)).toHaveLength(1);
});
it("never links a terminal approval or reveals a hidden claim", () => {
  const html = renderToStaticMarkup(
    <HelpersPanel
      taskId={taskId}
      agentId={m.agentId}
      helpers={[
        { ...rest[0]!, status: "stopped", canStop: false, claims: [{ text: "Hidden claim", evidence: [] }] },
      ]}
      unavailable="stopped"
    />,
  );
  expect(html).not.toContain(approvalId);
  expect(html).not.toContain("Hidden claim");
});
