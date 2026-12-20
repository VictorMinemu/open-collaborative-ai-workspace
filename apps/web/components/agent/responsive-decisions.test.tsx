import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MyApprovalPermissions } from "@/components/approvals/approval-permissions";
import { Dialog } from "@/components/ui/dialog";
import { DecisionConfirmView, type DetailGate } from "./approvals/approval-item-decision";

it("provides a stable keyboard return point when the last permission disappears", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MyApprovalPermissions />
    </QueryClientProvider>,
  );
  expect(html).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Remembered approvals<\/h2>/iu);
});

const render = (gate: DetailGate, block: string | null = null) =>
  renderToStaticMarkup(
    <Dialog open>
      <DecisionConfirmView
        outcome="approved"
        copy={{
          title: "Allow this action?",
          body: "Send this value to the selected project.",
          confirm: "Allow this action for this request only",
          note: false,
        }}
        agent="Alex"
        approveIcon={Check}
        gate={gate}
        duration={<p>Once for this project</p>}
        values={gate.state === "ready" ? { json: '{"count":2}', bytes: 11 } : null}
        block={block}
        note=""
        noteId="decision-note"
        onNote={vi.fn()}
        busy={false}
        openHref="/agent/approvals"
        failedText="Open the current request."
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />
    </Dialog>,
  );
it("keeps the confirmation controls clear of the keyboard, wrapped and unavailable when the real review changes", () => {
  for (const state of ["loading", "failed", "changed", "ready"] as const) {
    const html = render({ state });
    const button = html.match(/<button[^>]*data-testid="approval-item-confirm-submit"[^>]*>/u)?.[0];
    expect(button).toBeDefined();
    expect(button?.includes('disabled=""')).toBe(state !== "ready");
    expect(html.includes("Once for this project")).toBe(state === "ready");
    expect(html).toContain("safe-area-inset-bottom");
    expect(button).toContain("max-lg:min-h-11");
    expect(button).toContain("whitespace-normal");
    expect(html.indexOf(">Cancel")).toBeLessThan(html.indexOf("approval-item-confirm-submit"));
  }
  const denied = render({ state: "ready" }, "Only the current reviewer can decide.");
  expect(denied).toContain("Only the current reviewer can decide.");
  expect(denied.match(/<button[^>]*data-testid="approval-item-confirm-submit"[^>]*>/u)?.[0]).toContain(
    'disabled=""',
  );
});
