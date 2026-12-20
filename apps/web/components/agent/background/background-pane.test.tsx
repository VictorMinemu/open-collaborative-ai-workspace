import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BackgroundPane } from "./background-pane";

vi.mock("next/navigation", () => ({ usePathname: () => "/agent" }));
it("does not render hidden children on denial, error or a pending read", () => {
  for (const state of ["loading", "unavailable", "error", "ready"] as const) {
    const html = renderToStaticMarkup(
      <BackgroundPane page="missions" agentName="Nova" backHref="/agent" state={state} retry={() => {}}>
        EVIDENCE_CANARY
      </BackgroundPane>,
    );
    expect(html.includes("EVIDENCE_CANARY")).toBe(state === "ready");
    expect(html.includes("This item is unavailable.")).toBe(state === "unavailable");
    expect(html.includes("Retry")).toBe(state === "error");
    expect(html).toContain("Missions");
    expect(html).toContain("Nova");
  }
});
