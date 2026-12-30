import type { Notification } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { actionOf, InboxItem } from "./inbox";

/**
 * The inbox row of an agent chat (07.23 D-13, U-6, UI-SPEC § 5.7): "{Agent} wrote in «{title}»" for a chat the agent
 * wrote in by itself, linking to the chat; any other agent chat notification links to its message in the Agent section.
 */

const CHAT = "6f1c1a52-2b8e-4a36-9a43-0d2d4f1b7e01";
const NOVA = "0b7f2f5e-8f3e-4f0a-b0a5-5b8d1d0c9a11";
const MSG = "1d2c3b4a-5e6f-4a70-8b91-a2b3c4d5e6f7";
const NOW = Date.parse("2026-12-09T12:00:00.000Z");

function item(over: Partial<Notification> = {}): Notification {
  return {
    id: "3f4e5d6c-7a8b-4c9d-8e0f-a1b2c3d4e5f6",
    kind: "agent_chat_opened",
    conversation: {
      id: CHAT,
      kind: "agent_chat",
      name: null,
      label: "Q1 launch plan",
      visibility: "private",
      archived: false,
    },
    messageId: MSG,
    threadRootId: null,
    actor: { kind: "agent", id: NOVA, displayName: "Nova" },
    snippet: "Here is the plan for Q1",
    createdAt: "2026-12-09T11:58:00.000Z",
    readAt: null,
    ...over,
  };
}

const render = (n: Notification) =>
  renderToStaticMarkup(<InboxItem n={n} now={NOW} onOpen={() => undefined} />);

describe("inbox: agent chats", () => {
  it("reads “wrote in «title»” next to the agent and opens the chat", () => {
    expect(actionOf(item())).toBe("wrote in «Q1 launch plan»");
    const out = render(item());
    expect(out).toContain(">Nova<");
    expect(out).toContain("wrote in «Q1 launch plan»");
    expect(out).toContain(`href="/agent/c/${CHAT}"`);
  });

  it("opens any other notification of an agent chat at its message in the Agent section", () => {
    const out = render(item({ kind: "dm" }));
    expect(out).toContain(`href="/agent/c/${CHAT}?m=${MSG}"`);
    expect(actionOf(item({ kind: "dm" }))).toBe("sent you a message");
  });

  it("keeps a DM's permalink", () => {
    const out = render(
      item({
        kind: "dm",
        conversation: { ...item().conversation, kind: "dm", label: "Nova" },
      }),
    );
    expect(out).toContain(`href="/chat/dm/${CHAT}?m=${MSG}"`);
  });
});
