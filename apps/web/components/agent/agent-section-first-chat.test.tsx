import type { AgentChatSummary, OnboardingState, PersonalAgent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { onboardingKeys } from "@/lib/onboarding-queries";
import { AgentSection } from "./agent-section";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/components/shell/module-gate", () => ({ useModule: () => "on", ModuleOff: () => null }));
vi.mock("./agent-chat-list", () => ({ AgentChatList: () => null }));
vi.mock("@/components/chat/private-bot-chat-view", () => ({
  PrivateBotChatView: () => <div data-testid="chat-body" />,
}));

/**
 * The first chat's body depends on the interview's state (offer strip or not). Showing it before that answer and
 * swapping it after mounted the composer twice: a file picked in between was lost.
 */
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0000000000b1";
const CHAT = "7a1e2b3c-4d5e-4f60-8a71-000000000c01";
const agent: PersonalAgent = {
  id: AGENT,
  name: "Nova",
  avatarUrl: null,
  color: "emerald",
  status: "ready",
  dmId: CHAT,
  unreadChats: 0,
};

function render(status: PersonalAgent["status"], onboarding?: OnboardingState | null) {
  const qc = new QueryClient();
  qc.setQueryData(agentKeys.personal, { bots: [{ ...agent, status }], max: 3 });
  qc.setQueryData(agentKeys.chat(CHAT), { id: CHAT, agentId: AGENT, isFirstChat: true } as AgentChatSummary);
  if (onboarding !== undefined) qc.setQueryData(onboardingKeys.state(AGENT), onboarding);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentSection slug={[AGENT, "c", CHAT]} />
    </QueryClientProvider>,
  );
}

describe("an open agent chat", () => {
  it("shows its body only once the interview's state is known", () => {
    expect(render("ready")).not.toContain("chat-body");
    expect(render("ready", null)).toContain("chat-body");
  });
  it("does not wait for an agent that is turned off (nothing is asked)", () => {
    expect(render("disabled")).toContain("chat-body");
  });
});
