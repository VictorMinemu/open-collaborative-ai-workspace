"use client";

import { type AgentChatSummary, agentChatEmojiGlyph } from "@ocw/contracts";
import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { agentColorVar, chatTitle } from "./model";

/**
 * The chat half of the Agent band (UI-SPEC § 5.1, U-1): one `h-14 border-b` row beside the list header, so the two read
 * as one top bar. This plan draws its static parts: the back link on phones, the emoji tile in the agent's soft colour,
 * the `<h1>` title ("New chat", muted, while the first exchange is not titled yet) and the Archived badge. Rename, the
 * emoji picker, the menu, Stop and the dock buttons expand it (plans 23, 24, 26, 30).
 *
 * `chat: null` is the New chat screen (§ 5.8): the 💬 tile and "New chat", not renamable.
 */
export function AgentChatHeader({
  agent,
  chat,
  backHref,
}: {
  agent: { id: string; name: string; color: string };
  chat: AgentChatSummary | null;
  /** Below 768 the chat is its own screen: the back link to the list comes first (44 × 44). */
  backHref: string | null;
}) {
  const pending = !chat || chat.titleSource === "pending";
  const title = chat ? chatTitle(chat) : "New chat";
  return (
    <header
      data-testid="agent-chat-header"
      className="flex h-14 shrink-0 items-center gap-1 border-b px-2 sm:px-4"
    >
      {backHref ? (
        <Link
          href={backHref}
          aria-label="All chats"
          data-testid="agent-back"
          className="-ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <ChevronLeft className="size-5" />
        </Link>
      ) : null}
      <span
        aria-hidden
        data-testid="agent-chat-emoji"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-[18px] leading-none"
        style={{ backgroundColor: agentColorVar(agent.color, "soft") }}
      >
        {agentChatEmojiGlyph(chat?.emoji ?? "chat")}
      </span>
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <h1 className="flex min-w-0 items-center">
          <span
            data-testid="agent-chat-title"
            className={cn(
              "min-w-0 truncate px-1 py-0.5 font-semibold text-[15px] tracking-tight",
              pending && "text-muted-foreground",
            )}
          >
            {title}
          </span>
          {chat?.archived ? (
            <span
              data-testid="agent-chat-archived-badge"
              className="ml-1.5 shrink-0 rounded-[4px] bg-muted px-1.5 py-px font-medium text-[11px] text-muted-foreground"
            >
              Archived
            </span>
          ) : null}
        </h1>
      </div>
    </header>
  );
}
