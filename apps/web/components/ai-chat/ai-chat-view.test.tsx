import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AiChatView } from "./ai-chat-view";

const view = vi.hoisted(() => ({ access: "loading" as "loading" | "read" | "write" }));

vi.mock("@/lib/ai-chat-queries", () => ({
  // A replayed message can arrive before the GET describing the viewer and participants.
  useAiChat: () => ({
    messages: [{ id: "message", authorKind: "user" }],
    isPending: false,
    typers: [],
    queue: null,
    snapshot:
      view.access === "loading"
        ? undefined
        : {
            chat: {
              shared: true,
              settings: { tools: { web: false } },
              access: view.access === "read" ? "view" : "chat",
              viewerCan: view.access === "write" ? ["ai_chat.use"] : [],
            },
          },
  }),
  useAiChatSummary: () => undefined,
  useAiChatSettingsLive: () => undefined,
  useAiModels: () => ({ isPending: false }),
  useAiParticipants: () => ({}),
}));
vi.mock("@/lib/queries", () => ({ useMe: () => ({ data: { user: { id: "viewer" } } }) }));
vi.mock("@/lib/attachment-queries", () => ({ useAttachmentsConfig: () => ({}) }));
vi.mock("@/components/chat/use-chat-directory", () => ({ useOrgDirectory: () => ({}) }));
vi.mock("@/components/chat/typing", () => ({ TypingIndicator: () => null }));
vi.mock("./ai-message-list", () => ({ AiMessageList: () => <div>Message received</div> }));
vi.mock("./ai-chat-header", () => ({
  AiChatPlainHeader: () => null,
  AiChatHeader: () => null,
  AiChatMenuItem: () => null,
}));
vi.mock("./ai-composer", () => ({
  AiComposer: ({ multiplayer }: { multiplayer?: boolean }) => (
    <textarea name={multiplayer ? "shared" : "solo"} />
  ),
}));

function screen(access: typeof view.access) {
  view.access = access;
  return renderToStaticMarkup(<AiChatView chatId="existing" />);
}

it("does not offer a disposable solo draft before the shared chat snapshot arrives", () => {
  const waiting = screen("loading");
  expect(waiting).toContain("Message received");
  expect(waiting).not.toContain("<textarea");
  expect(waiting).not.toContain("You can view this chat");
  const read = screen("read");
  expect(read).toContain("You can view this chat");
  expect(read).not.toContain("<textarea");
  expect(screen("write")).toContain('name="shared"');
});
