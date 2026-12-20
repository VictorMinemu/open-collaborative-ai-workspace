import { expect, it } from "vitest";
import { askContextBody, canSuggestContext } from "@/lib/ask-context-store";
import { openAskMyAgent } from "@/lib/open-context";

const ref = { kind: "channel" as const, conversationId: "10000000-0000-4000-a000-000000000002" };
it("opens one default agent chat, except on phones where it carries only ids into a new chat", () => {
  const input = { agentId: "a", chatId: "c", ref, viewport: 1280 };
  expect(openAskMyAgent(input)).toEqual({
    kind: "dock",
    item: { kind: "agent_chat", conversationId: "c", agentId: "a" },
  });
  expect(openAskMyAgent({ ...input, viewport: 390 })).toMatchObject({
    kind: "navigate",
    href: expect.stringMatching(/^\/agent\/c\/new\?agent=a&ctx=channel/u),
  });
  expect(canSuggestContext(true, "dock")).toBe(true);
  expect(canSuggestContext(false, "dock")).toBe(false);
  expect(canSuggestContext(true, "quick")).toBe(false);
  expect(canSuggestContext(true, "page")).toBe(false);
  expect(askContextBody([{ ref, label: "sensitive title" }])).toEqual({ contextRefs: [ref] });
  expect(askContextBody([])).toEqual({});
});
