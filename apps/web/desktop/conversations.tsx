import { lazy } from "react";
import ApprovalsLayout from "@/app/(app)/approvals/layout";
import { AgentSection } from "@/components/agent/agent-section";
import { AiChatView } from "@/components/ai-chat/ai-chat-view";
import { ChannelView } from "@/components/chat/channel-view";
import { ChatHome } from "@/components/chat/chat-home";
import { ChatSidebar } from "@/components/chat/chat-sidebar";
import { DmView } from "@/components/chat/dm-view";
import { Inbox } from "@/components/chat/inbox";
import { SavedView } from "@/components/chat/saved-view";
import { AiChatsView } from "@/components/chat/views/ai-chats-view";
import { AllView } from "@/components/chat/views/all-view";
import { ThreadsView } from "@/components/chat/views/threads-view";
import { ModuleGate } from "@/components/shell/module-gate";
import type { LocalRoute } from "./router";
import "@/app/(app)/chat/chat.css";

const Incognito = lazy(() =>
  import("@/components/ai-chat/incognito-chat").then(({ IncognitoChat }) => ({ default: IncognitoChat })),
);
const SharedAI = lazy(() =>
  import("@/components/ai-chat/share-view").then(({ ShareView }) => ({ default: ShareView })),
);

// Use the browser's client views and layout boundaries. The Next page wrappers
// resolve server parameters and metadata and cannot run in the desktop window.
function ChatContent({ route }: { route: LocalRoute }) {
  const { channelId, conversationId, chatId, view } = route.params;
  if (route.kind === "channel" && channelId) return <ChannelView key={channelId} channelId={channelId} />;
  if (route.kind === "dm" && conversationId)
    return <DmView key={conversationId} conversationId={conversationId} />;
  if (route.kind === "ai")
    return (
      <ModuleGate module="ai_chats">
        {route.params.shareId ? (
          <SharedAI key={route.params.shareId} shareId={route.params.shareId} />
        ) : chatId === "incognito" ? (
          <Incognito />
        ) : chatId ? (
          <AiChatView key={chatId} chatId={chatId === "new" ? null : chatId} />
        ) : (
          <AiChatsView />
        )}
      </ModuleGate>
    );
  if (view === "mentions") return <Inbox />;
  if (view === "saved") return <SavedView />;
  if (view === "threads") return <ThreadsView />;
  if (view === "all") return <AllView />;
  return <ChatHome />;
}
export function ConversationContent({ route }: { route: LocalRoute }) {
  if (route.kind === "agent") return <AgentSection slug={route.pathname.split("/").slice(2)} />;
  if (route.kind === "approvals") return <ApprovalsLayout>{null}</ApprovalsLayout>;
  if (!["chat", "channel", "dm", "ai"].includes(route.kind)) return null;
  return (
    <>
      <ChatSidebar />
      <ChatContent route={route} />
    </>
  );
}
