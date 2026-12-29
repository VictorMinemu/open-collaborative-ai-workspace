import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NewAgentChat } from "./new-agent-chat";

/**
 * The new chat screen takes files (quick 261228-grd): with no chat yet, its composer uploads into the agent's DM
 * (`dmId`), so the paperclip shows whenever storage is on; an agent without a DM keeps a text-only composer.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));
// The desk below the heading is its own feature; here it renders nothing.
vi.mock("./today/today", () => ({ Today: () => null }));

const AGENT = {
  id: "00000000-0000-4000-8000-0000000000b1",
  name: "Victor's assistant",
  avatarUrl: null,
  color: "violet",
  status: "ready",
} as const;
const DM = "00000000-0000-4000-8000-0000000000d1";

function render(dmId: string | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["attachments", "config"], {
    enabled: true,
    maxBytes: 1024,
    maxPerMessage: 10,
    reason: null,
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <NewAgentChat agent={{ ...AGENT, dmId }} header={null} autoFocus={false} />
    </QueryClientProvider>,
  );
}

describe("new agent chat: files", () => {
  it("offers the paperclip when the agent has its DM to stage uploads in", () => {
    expect(render(DM)).toContain('data-testid="attach-file"');
  });

  it("stays text-only without a DM", () => {
    expect(render(null)).not.toContain('data-testid="attach-file"');
  });
});
