import type { Agent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BotCard, MessageBotButton } from "./bot-card";

const mutate = vi.fn();
const push = vi.fn();
vi.mock("@/lib/bots-queries", () => ({ useOpenDm: () => ({ mutate, isPending: false }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

/**
 * "Message" on a bot (07.23 UI-SPEC § 9.4, AGS-01): a personal agent opens its Agent section, `/agent/<botId>`, as a
 * plain link that never opens the old DM; a team bot still opens (or creates) its DM. Static markup in node.
 */

const NOVA = "00000000-0000-4000-8000-0000000000a1";
const SCOUT = "00000000-0000-4000-8000-0000000000a2";

function agent(id: string, name: string, scope: "team" | "personal"): Agent {
  return {
    id,
    organizationId: "00000000-0000-4000-8000-000000000001",
    name,
    username: name.toLowerCase(),
    avatarUrl: null,
    description: null,
    instructions: "",
    modelProvider: "mock",
    modelId: "mock-1",
    runtime: "openclaw",
    status: "ready",
    statusMessage: null,
    createdBy: null,
    createdAt: "2026-11-03T09:00:00.000Z",
    updatedAt: "2026-11-03T09:00:00.000Z",
    scope,
    ownerUserId: null,
    unitId: null,
    unit: null,
    viewerCan: ["bot.read"],
  } as Agent;
}

function render(a: Agent): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MessageBotButton agent={a} />
    </QueryClientProvider>,
  );
}

/** The element carrying `data-testid="bot-message"`: its tag and attributes. */
const control = (html: string) => /<(a|button)\b[^>]*data-testid="bot-message"[^>]*>/.exec(html);

describe("Message on a bot (07.23 UI-SPEC § 9.4)", () => {
  beforeEach(() => {
    mutate.mockClear();
    push.mockClear();
  });

  it("a personal agent links to its Agent section and never opens the DM", () => {
    const html = render(agent(NOVA, "Nova", "personal"));
    const el = control(html);
    expect(el?.[1]).toBe("a");
    expect(el?.[0]).toContain(`href="/agent/${NOVA}"`);
    expect(html).toContain("Message");
    expect(html).not.toContain("/chat/dm/");
    expect(mutate).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("a team bot keeps the button that opens its DM", () => {
    const html = render(agent(SCOUT, "Scout", "team"));
    const el = control(html);
    expect(el?.[1]).toBe("button");
    expect(el?.[0]).not.toContain("href=");
    expect(html).not.toContain("/agent/");
    expect(html).toContain("Message");
  });
});

it("keeps configuration instructions out of the directory when the description is empty", () => {
  const assistant = {
    ...agent(NOVA, "Nova", "personal"),
    instructions: "Internal prompt for test",
    description: null,
  };
  const html = renderToStaticMarkup(
    <BotCard agent={assistant} onOpen={() => {}} onAddToChannel={() => {}} />,
  );
  expect(html).not.toContain(assistant.instructions);
  expect(html).toContain("Nova");
});
