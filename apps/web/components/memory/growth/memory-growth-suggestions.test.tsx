import type { GrowthRunDetail } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GrowthSuggestions } from "./growth-suggestions";

type Item = GrowthRunDetail["suggestions"][number];
const item: Item = {
  id: "suggestion",
  state: "pending",
  action: "automation",
  observations: 3,
  approvalId: "approval",
  conversationId: "at",
  messageId: "card",
  skillId: null,
  name: "Weekly notes",
  schedule: { cron: "0 9 * * 1", timeZone: "Europe/Paris" },
};
const render = (input: Partial<Item> = {}) =>
  renderToStaticMarkup(<GrowthSuggestions items={[{ ...item, ...input }]} />);
it("shows one decision link with the current occurrence count, destination and clock", () => {
  const html = render();
  expect(html).toContain("Seen in 3 messages");
  expect(html).toContain("Weekly notes");
  expect(html).toContain("Europe/Paris");
  expect(html).toContain("private chat");
  expect(html).toContain("only after approval");
  expect(html.match(/href=/gu)).toHaveLength(1);
  expect(html).toContain("/agent/c/at?m=card");
  expect(html).not.toMatch(/<button|Approve now/);
  expect(render({ action: "skill", observations: 5 })).toContain("Seen in 5 messages");
  expect(render({ action: "style" })).toContain("From your own sent messages");
  expect(render({ action: "memory", messageId: null, conversationId: null })).toContain(
    "/memory/proposals/approval",
  );
  expect(
    render({ action: "improvement", skillId: "skill", messageId: null, conversationId: null }),
  ).toContain("/skills/skill?improvement=suggestion");
});
it("keeps closed or hidden origins free of stale names, counts and links", () => {
  for (const state of ["expired", "stale", "applied", "declined"] as const) {
    const html = render({ state });
    expect(html).not.toMatch(/href|Weekly notes|Seen in|Europe\/Paris|card/);
    expect(html).toContain(
      { expired: "Expired", stale: "Out of date", applied: "Applied", declined: "Declined" }[state],
    );
  }
  expect(render({ messageId: null })).not.toMatch(/href|Weekly notes|Seen in|Europe\/Paris/);
  expect(render({ approvalId: null })).not.toMatch(/href|Weekly notes|Seen in|Europe\/Paris/);
});
