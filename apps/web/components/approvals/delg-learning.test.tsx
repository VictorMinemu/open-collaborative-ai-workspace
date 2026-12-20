import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LookupReview } from "./lookup-review";

it("renders only the exact disclosed record, destination and result type", () => {
  const v = renderToStaticMarkup(
    <LookupReview
      review={{
        ruleId: "00000000-0000-4000-8000-000000000001",
        revision: 2,
        installation: "Warehouse A",
        destination: "https://inventory.example.test/mcp",
        operation: "read_record",
        arguments: { id: 17 },
      }}
    />,
  );
  for (const item of [
    "Warehouse A",
    "17",
    "read_record",
    "Available or unavailable",
    "https://inventory.example.test/mcp",
    "Once only",
  ])
    expect(v).toContain(item);
  expect(v).not.toContain("00000000-");
});

import { type AdaptiveOutcome, AdaptiveReport } from "@ocw/contracts";
import { reportBody } from "@/lib/adaptive-queries";
import { OutcomeView, UndoActivationView } from "./adaptive-mine";

it("reports only an exact successful automatic result and keeps undo distinct", () => {
  const outcome: AdaptiveOutcome = {
    ruleId: "00000000-0000-4000-8000-000000000001",
    revision: 2,
    occurrenceId: "00000000-0000-4000-8000-000000000002",
    actionHash: "1".repeat(64),
    mode: "automatic",
    at: "2026-09-28T13:00:00.000Z",
    result: "succeeded",
    reported: false,
  };
  const render = (v: AdaptiveOutcome) =>
    renderToStaticMarkup(<OutcomeView item={v} busy={false} report={() => {}} />);
  expect(render(outcome)).toContain("Report incorrect result");
  expect(render(outcome)).not.toContain(outcome.actionHash);
  expect(render(outcome)).not.toContain("Undo activation");
  for (const item of [
    { ...outcome, reported: true },
    { ...outcome, mode: "manual" as const },
    ...(["failed", "unknown", "pending", "denied"] as const).map((result) => ({ ...outcome, result })),
  ]) {
    expect(render(item)).not.toContain("Report incorrect result");
    expect(reportBody(item)).toBeNull();
  }
  expect(AdaptiveReport.parse(reportBody(outcome))).toMatchObject({
    occurrenceId: outcome.occurrenceId,
    actionHash: outcome.actionHash,
    revision: 2,
  });
  expect(render({ ...outcome, result: "unknown" })).toContain("Unknown result");
  const undo = renderToStaticMarkup(<UndoActivationView busy={false} undo={() => {}} />);
  expect(undo).toContain("Undo activation");
  expect(undo).toContain("If you undo activation");
  expect(undo).toContain("Future requests will need review. This cannot undo completed work.");
  expect(undo).not.toContain("Report incorrect result");
});
