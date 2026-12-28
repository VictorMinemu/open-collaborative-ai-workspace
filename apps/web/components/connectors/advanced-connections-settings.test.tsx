import { type AdvancedStatusView, CONNECT_COPY } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useModule } from "@/components/shell/module-gate";
import { advancedStatusKey } from "@/lib/advanced-queries";
import { useCan } from "@/lib/permissions";
import { AdvancedConnectionsSettings } from "./advanced-connections-settings";

vi.mock("@/lib/permissions", () => ({ useCan: vi.fn() }));
vi.mock("@/components/shell/module-gate", () => ({ useModule: vi.fn() }));
function render(
  state: AdvancedStatusView["state"],
  allowed = true,
  bots: ReturnType<typeof useModule> = "on",
) {
  vi.mocked(useCan).mockReturnValue(allowed);
  vi.mocked(useModule).mockReturnValue(bots);
  const qc = new QueryClient();
  qc.setQueryData(advancedStatusKey, { state, waitingCount: 2, services: ["Gmail"] });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AdvancedConnectionsSettings />
    </QueryClientProvider>,
  ).replaceAll("&#x27;", "'");
}
it.each(["en", "es"] as const)(
  "keeps plan usage visible when on with the key form closed (%s)",
  (language) => {
    vi.stubGlobal("navigator", { language });
    try {
      const html = render("on");
      expect(html).not.toContain("<input");
      expect(html).toContain(CONNECT_COPY[language].advanced_settings_disclosure);
      expect(html).toContain(CONNECT_COPY[language].advanced_disclosure);
      expect(html).toContain(CONNECT_COPY[language].advanced_settings_lead);
      expect(html).toContain(CONNECT_COPY[language].advanced_settings_it);
      expect(html).not.toContain("2026");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
it("requires management access and always discloses storage, export and key replacement to admins", () => {
  expect(render("off", false)).toBe("");
  expect(useCan).toHaveBeenCalledWith("mcp.manage");
  for (const state of ["on", "off", "needs_key", "unavailable"] as const) {
    const out = render(state);
    expect(out).toContain('id="advanced"');
    expect(out).toContain(CONNECT_COPY.en.advanced_settings_disclosure);
    if (state === "unavailable") {
      expect(out).not.toMatch(/<button|<input/);
      continue;
    }
    expect(out).toContain(CONNECT_COPY.en.advanced_settings_it);
    expect(out).not.toContain('href="/settings/mcp-servers"');
    expect(out).toMatch(new RegExp(`role="status"[^>]*>${CONNECT_COPY.en[`advanced_settings_${state}`]}<`));
    if (state === "on") {
      expect(out).not.toContain("<input");
      expect(out).toContain("Replace key");
      expect(out).toContain("Turn off");
      expect(out.match(/max-lg:h-11/g)).toHaveLength(2);
    } else {
      expect(out).toContain("Gmail");
      expect(out).toContain("Composio key");
      expect(out).toContain("Turn on for the company");
    }
  }
});
it.each(["off", "loading"] as const)("stays hidden while the Bots module is %s, even for admins", (bots) => {
  expect(render("on", true, bots)).toBe("");
  expect(useModule).toHaveBeenCalledWith("bots");
});
