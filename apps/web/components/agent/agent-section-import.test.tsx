import type { PersonalAgent } from "@ocw/contracts";
import { Import } from "lucide-react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FilesPage } from "@/components/files/files-page";
import { AgentPagePane } from "./agent-page-pane";
import { agentOwnPage } from "./agent-section";
import { ImportPage } from "./import/import-page";
import { agentPath, resolveAgentRoute } from "./model";
import { ScheduledPage } from "./scheduled/scheduled-page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * 07.26-31 (R1, UI-SPEC § 4.1): `/agent/<botId>/import` is the agent's own page beside its chat list, like Scheduled and
 * Files. `agentOwnPage` picks it from the route; a foreign or unknown id never reaches it (the section's unavailable
 * state, unchanged).
 */

/** "b1": route segments are ids, so the agent's id is a UUID. */
const B1 = "0b5f0d8e-6c1e-4d6b-9a52-0000000000b1";
const C1 = "7a1e2b3c-4d5e-4f60-8a71-000000000c01";

const NOVA_AGENT: PersonalAgent = {
  id: B1,
  name: "Nova",
  avatarUrl: null,
  color: "emerald",
  status: "ready",
  dmId: null,
  unreadChats: 0,
};

const element = (node: ReactNode): ReactElement<Record<string, unknown>> => {
  if (!isValidElement<Record<string, unknown>>(node)) throw new Error("not an element");
  return node;
};

describe("/agent/b1/import renders ImportPage in AgentPagePane page 'import'", () => {
  it("the import route is the agent's Import page, with the phone back link to its list", () => {
    const route = resolveAgentRoute([B1, "import"]);
    expect(route).toEqual({ kind: "import", botId: B1 });
    const wide = element(agentOwnPage(route, NOVA_AGENT, true));
    expect(wide.type).toBe(ImportPage);
    expect(wide.props.agent).toBe(NOVA_AGENT);
    expect(wide.props.backHref).toBeNull();
    const phone = element(agentOwnPage(route, NOVA_AGENT, false));
    expect(phone.type).toBe(ImportPage);
    expect(phone.props.backHref).toBe(agentPath(B1));
  });

  it("the Import page's frame is AgentPagePane page='import'", () => {
    const out = renderToStaticMarkup(
      <AgentPagePane
        page="import"
        icon={Import}
        title="Import from another assistant"
        backHref={null}
        status=""
      >
        <p>body</p>
      </AgentPagePane>,
    );
    expect(out).toContain('data-testid="agent-page"');
    expect(out).toContain('data-page="import"');
    expect(out).toContain("Import from another assistant");
  });

  it("Scheduled and Files are still the agent's own pages; its list and chats are not pages", () => {
    const scheduled = element(agentOwnPage({ kind: "scheduled", botId: B1 }, NOVA_AGENT, false));
    expect(scheduled.type).toBe(ScheduledPage);
    expect(scheduled.props.backHref).toBe(agentPath(B1));
    expect(
      element(agentOwnPage({ kind: "scheduled", botId: B1 }, NOVA_AGENT, true)).props.backHref,
    ).toBeNull();
    const filesRoute = resolveAgentRoute([B1, "files"]);
    const files = element(agentOwnPage(filesRoute, NOVA_AGENT, true));
    expect(files.type).toBe(FilesPage);
    expect(files.props.route).toBe(filesRoute);
    expect(agentOwnPage({ kind: "agent", botId: B1 }, NOVA_AGENT, true)).toBeUndefined();
    expect(agentOwnPage({ kind: "chat", botId: B1, chatId: C1 }, NOVA_AGENT, true)).toBeUndefined();
    expect(agentOwnPage({ kind: "new", botId: B1 }, NOVA_AGENT, true)).toBeUndefined();
  });
});
