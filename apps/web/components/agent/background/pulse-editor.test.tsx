import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PulseEditor, PulseReviewPanel } from "./pulse-editor";
import { preview, pulse } from "./test-pulse";

it("reviews days on both sides of midnight, the shared impact and the next two checks before enabling", () => {
  const html = renderToStaticMarkup(
    <PulseReviewPanel preview={preview} busy={false} edit={() => {}} enable={() => {}} />,
  );
  expect(html).toMatch(/<h3[^>]*>Review pulse<\/h3>[\s\S]*<h4[^>]*>Daily pulse limit/);
  for (const text of [
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
    "Sat",
    "22:15",
    "06:30",
    "America/Bogota",
    "2 other",
    "mock-1",
    "0.004567",
    "Next checks",
    "Enable pulse",
  ])
    expect(html).toContain(text);
});
it("requires explicit time zone confirmation and a separate review step", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <PulseEditor agentId="test" view={pulse} reload={() => {}} close={() => {}} />
    </QueryClientProvider>,
  );
  expect(html).toContain("Confirm time zone");
  expect(html).toContain("Daily pulse limit · USD");
  expect(html).toContain("Review");
  expect(html).not.toContain("Enable pulse");
});
