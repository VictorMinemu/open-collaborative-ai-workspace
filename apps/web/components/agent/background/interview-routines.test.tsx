import { randomUUID } from "node:crypto";
import { type Automation, ROUTINE_TEMPLATES, type RoutineList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RoutineChoices } from "./routines";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const data: RoutineList = {
  model: null,
  models: [],
  modelPerAutomation: true,
  items: ROUTINE_TEMPLATES.map((t) => ({ templateId: t.id, pendingApprovalId: null, automation: null })),
};
const render = (items: RoutineList["items"], compact = true, checking = false) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <RoutineChoices
        agentId={randomUUID()}
        data={{ ...data, items }}
        compact={compact}
        checking={checking}
      />
    </QueryClientProvider>,
  );
it("offers three independent reviews and leaves all off while the interview runs", () => {
  const out = render(data.items);
  for (const { name } of ROUTINE_TEMPLATES) expect(out).toContain(`Review ${name}`);
  expect(out.match(/>Off</g)).toHaveLength(3);
  expect(out).toContain("You can choose these later in Tools → Jobs.");
  expect(out).not.toMatch(/checked|Create routine|Enable all|Confirm profile/);
});
it("keeps a focus target for each saved routine when a refresh removes its review button", () => {
  const headings = render(data.items, false, true).match(/<h3[^>]*tabindex="-1"[^>]*>[^<]+<\/h3>/gi);
  expect(headings).toHaveLength(3);
  for (const { name } of ROUTINE_TEMPLATES) expect(headings?.some((h) => h.includes(name))).toBe(true);
});
it("keeps pending and active items distinct", () => {
  const [first, second, third] = data.items;
  if (!first || !second || !third) throw Error("Missing choices");
  const out = render([
    { ...first, pendingApprovalId: randomUUID() },
    { ...second, automation: { id: randomUUID(), status: "active" } as Automation },
    third,
  ]);
  expect(out).toContain("Waiting for approval");
  expect(out).toContain("View schedule");
  expect(out).toContain("Pause");
  expect(out).not.toContain("Review Morning briefing");
  expect(out).toContain("Review Ideas for automations");
});
