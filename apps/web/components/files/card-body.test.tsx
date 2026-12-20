import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { cardFromQuery, cardHref, cardTarget } from "@/lib/file-card-queries";
import { CardFacts } from "./card-body";

const id = "01a11635-d6e7-7c87-9f17-0000000000f1";
const agentId = "01a11635-d6e7-7c87-9f17-0000000000f2";
it("maps virtual URLs by id only and refuses unknown roots or a path outside a skill", () => {
  for (const root of ["automation", "connector", "skill-card"] as const) {
    const ref = { root, id, agentId };
    const url = new URL(cardHref(ref, true), "https://example.test");
    expect(url.searchParams.get("mode")).toBe("text");
    expect(cardFromQuery(agentId, url.searchParams)).toEqual(ref);
    expect(cardTarget(ref)).toMatch(/^\/(?:connectors|skills|agent)\//);
    url.searchParams.set("file", "../account");
    expect(cardFromQuery(agentId, url.searchParams)).toBeNull();
  }
  expect(cardFromQuery(agentId, new URLSearchParams({ root: "files", ref: id }))).toBeNull();
});
it("labels the default account, escapes remote titles, and keeps changes on the owning page", () => {
  const html = renderToStaticMarkup(
    <CardFacts
      agentId={agentId}
      card={{
        kind: "connector",
        id,
        title: "<img src=x>",
        accounts: [{ label: "Work", isDefault: true }],
        status: "Connected",
        tools: 7,
        asks: 2,
      }}
    />,
  );
  expect(html).toContain("Work (default)");
  expect(html).toContain("Asks before");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<button");
});
it("shows the last run in the same localized form as the next run", () => {
  const at = "2026-12-11T18:04:00.000Z";
  const html = renderToStaticMarkup(
    <CardFacts
      agentId={agentId}
      card={{
        kind: "automation",
        id,
        title: "Weekly invoices",
        enabled: true,
        schedule: "Mondays",
        next: [at],
        notify: false,
        permissions: [],
        model: null,
        conversationId: null,
        lastRun: { status: "Done", at },
      }}
    />,
  );
  expect(html).toContain("Done · ");
  expect(html).not.toContain(at);
});
