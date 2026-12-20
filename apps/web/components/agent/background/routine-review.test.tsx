import { randomUUID } from "node:crypto";
import { ROUTINE_TEMPLATES, type RoutineList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RoutineReview } from "./routine-review";

const model = { provider: "mock", modelId: "mock-1" };
const data: RoutineList = { model, models: [model], modelPerAutomation: true, items: [] };
function render(list: RoutineList) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <RoutineReview
        agentId={randomUUID()}
        agentName="Nova"
        template={ROUTINE_TEMPLATES[0]}
        data={list}
        close={() => {}}
      />
    </QueryClientProvider>,
  );
}
it("explains the scope of one human review with no implicit model switch", () => {
  const html = render(data);
  for (const field of [
    "Nova",
    "Instructions",
    "Repeat",
    "Time zone",
    "Sources",
    "Delivery",
    "Notifications",
    "Model",
    "Create routine",
    "private",
    "Pulse",
  ])
    expect(html).toContain(field);
  expect(html).not.toContain("Request approval");
  expect(render({ ...data, model: null, models: [] })).toContain("Choose an allowed model");
});
