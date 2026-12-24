import { randomUUID } from "node:crypto";
import type { Notice } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { NoticeRow } from "./notice-row";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
function render(link: Notice["link"]) {
  const notice: Notice = {
    id: randomUUID(),
    kind: "automation.model_refused",
    source: "automation",
    agentId: null,
    title: "Sensitive old title",
    body: "Provider canary",
    link,
    state: "open",
    silent: false,
    seenAt: null,
    doneAt: null,
    snoozedUntil: null,
    createdAt: new Date().toISOString(),
  };
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <NoticeRow notice={notice} tab="open" />
    </QueryClientProvider>,
  );
}

it("gives a precise remedy for a verified schedule without copying old provider details", () => {
  const out = render({ kind: "scheduled", agentId: randomUUID(), automationId: randomUUID() });
  expect(out).toContain("Choose an allowed model in Tools → Jobs before the next run.");
  expect(out).not.toMatch(/Sensitive old title|Provider canary/);
});
it("keeps an unavailable refusal generic and unlinked", () => {
  const out = render(null);
  expect(out).toContain("An automated check needs attention.");
  expect(out).not.toMatch(/Sensitive old title|Provider canary|href=/);
});
