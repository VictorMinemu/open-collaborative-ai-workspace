"use client";

import type { AiChatSummary } from "@ocw/contracts";
import { ChevronRight, LockKeyhole, MessageCircle, MessagesSquare, SquarePen } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { sectionItemClass } from "@/components/shell/section-sidebar";
import { GroupableRow } from "@/components/shell/sidebar-groups";
import { SidebarSectionHeader } from "@/components/shell/sidebar-section-header";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { useAiChats, useSharedAiChats } from "@/lib/ai-chat-queries";
import { useSidebarSections } from "@/lib/sidebar-state";
import { cn } from "@/lib/utils";
import { ConversationBadge } from "./conversation-badge";

/** Rows the sidebar shows; the rest are one click away on /chat/ai. */
const SIDEBAR_CHATS = 5;

const ACTIVE_RE = /^\/chat\/ai\/([0-9a-f-]{36})(?:[/?#]|$)/u;

/**
 * "AI chats" in the chat sidebar (05-10, AICHAT-04), under the views: the member's five most recent chats (only they
 * ever see them), "New chat" and "See all". Live: a new chat, a generated title, a rename or an archive arrive as
 * `ai_chat.updated` on the member's `user:` topic (the sidebar's ListSync applies them to the same list cache).
 * Under them, "Shared with me" (06-03): up to five chats other members shared in place, each with its owner's name;
 * only when there is one. A new grant arrives live on the same topic. 06-08: shared chats the member takes part in
 * show their unread count (cleared when opened) and the "Answering" dot, from per-recipient `ai_chat.updated`.
 * Collapsed (ADR-0159), it keeps the open chat and the ones with something new. A chat in one of the person's groups
 * (`grouped`) shows there, and leaves its place here to the next one.
 */
export function AiChatsSection({ grouped = NONE }: { grouped?: ReadonlySet<string> }) {
  const pathname = usePathname();
  const { isOpen, toggle } = useSidebarSections();
  const open = isOpen("chat:ai");
  const activeId = activeAiChat(pathname);
  const rows = (data: ReturnType<typeof useAiChats>["data"]) =>
    (data?.pages ?? [])
      .flatMap((p) => p.chats)
      .filter((c) => !grouped.has(c.id))
      .slice(0, SIDEBAR_CHATS);
  const keep = (c: AiChatSummary) => open || c.id === activeId || c.generating || unreadOf(c, false) > 0;
  const list = useAiChats(false);
  const chats = rows(list.data);
  const shared = rows(useSharedAiChats().data);
  const shown = chats.filter(keep);
  const sharedShown = shared.filter(keep);

  return (
    <section
      aria-labelledby="ai-chats-heading"
      className="mb-4"
      data-testid="sidebar-ai-chats"
      data-collapsed={open ? undefined : "true"}
    >
      <SidebarSectionHeader
        touch
        announceHidden
        id="ai-chats-heading"
        title="AI chats"
        expanded={open}
        hidden={chats.length + shared.length - shown.length - sharedShown.length}
        onToggle={() => toggle("chat:ai")}
        action={
          <Tooltip content="New chat">
            <Link
              href="/chat/ai/new"
              aria-label="New chat"
              data-testid="sidebar-ai-new-chat"
              className={buttonVariants({ variant: "ghost", size: "icon-xs", className: "max-md:size-11" })}
            >
              <SquarePen />
            </Link>
          </Tooltip>
        }
      />
      {list.isPending && open ? (
        <div className="grid gap-1.5 px-2.5 pt-1">
          <Skeleton className="h-5" style={{ width: "70%" }} />
        </div>
      ) : (
        <nav aria-label="AI chats" className="grid grid-cols-1 gap-px">
          {open ? (
            <Link
              href="/chat/ai/incognito"
              prefetch={false}
              data-testid="sidebar-ai-incognito"
              aria-current={pathname === "/chat/ai/incognito" ? "page" : undefined}
              className={cn(sectionItemClass(pathname === "/chat/ai/incognito"), "min-h-11")}
            >
              <LockKeyhole aria-hidden className="size-4 shrink-0" />
              New incognito chat
            </Link>
          ) : null}
          {shown.map((c) => (
            <AiChatRow key={c.id} c={c} active={c.id === activeId} />
          ))}
          {!open ? null : (list.data?.pages[0]?.chats.length ?? 0) === 0 ? (
            <Link
              href="/chat/ai/new"
              data-testid="sidebar-ai-new-chat-row"
              className={cn(sectionItemClass(false), "text-muted-foreground")}
            >
              <span className="flex size-4 items-center justify-center rounded-[4px] bg-muted">
                <SquarePen className="size-3" />
              </span>
              New chat
            </Link>
          ) : (
            <Link
              href="/chat/ai"
              data-testid="sidebar-ai-see-all"
              className={cn(sectionItemClass(false), "text-muted-foreground")}
            >
              <ChevronRight aria-hidden className="size-4 shrink-0" />
              See all
            </Link>
          )}
        </nav>
      )}
      {sharedShown.length > 0 ? <SharedWithMe chats={sharedShown} activeId={activeId} /> : null}
    </section>
  );
}

const NONE: ReadonlySet<string> = new Set();

/** The AI chat on screen, from the path. */
export const activeAiChat = (pathname: string): string | null => ACTIVE_RE.exec(pathname)?.[1] ?? null;

/** An AI chat's row: a chat of the member's, or one shared with them (its owner on a second, quieter line). */
export function AiChatRow({ c, active }: { c: AiChatSummary; active: boolean }) {
  return (
    <GroupableRow button chat={{ id: c.id, title: c.title }}>
      {c.access !== undefined && c.access !== "owner" ? (
        <SharedChatLink c={c} active={active} />
      ) : (
        <OwnChatLink c={c} active={active} />
      )}
    </GroupableRow>
  );
}

function OwnChatLink({ c, active }: { c: AiChatSummary; active: boolean }) {
  const unread = unreadOf(c, active);
  return (
    <Link
      href={`/chat/ai/${c.id}`}
      data-testid="sidebar-ai-chat"
      data-chat-id={c.id}
      data-unread={unread > 0 || undefined}
      aria-current={active ? "page" : undefined}
      className={cn(sectionItemClass(active), unread > 0 && "font-semibold text-foreground")}
    >
      <MessageCircle aria-hidden className={cn("size-4 shrink-0", active ? "" : "text-muted-foreground")} />
      <span className="truncate">{c.title}</span>
      <RowStatus generating={c.generating} unread={unread} />
    </Link>
  );
}

function SharedChatLink({ c, active }: { c: AiChatSummary; active: boolean }) {
  const unread = unreadOf(c, active);
  return (
    <Link
      href={`/chat/ai/${c.id}`}
      data-testid="sidebar-ai-shared-chat"
      data-chat-id={c.id}
      data-unread={unread > 0 || undefined}
      aria-current={active ? "page" : undefined}
      className={cn(sectionItemClass(active), "h-auto min-h-8 items-start py-1.5")}
    >
      <MessagesSquare
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", active ? "" : "text-muted-foreground")}
      />
      <span className="grid min-w-0 flex-1 leading-tight">
        <span className={cn("truncate", unread > 0 && "font-semibold text-foreground")}>{c.title}</span>
        {c.owner ? (
          <span className="truncate font-normal text-[12px] text-muted-foreground">
            {c.owner.displayName}
          </span>
        ) : null}
      </span>
      {/* 06-08: every participant hears when an answer starts and ends (per-recipient summaries). */}
      <RowStatus generating={c.generating} unread={unread} className="mt-px self-start" />
    </Link>
  );
}

/** Chats shared with the member. */
function SharedWithMe({ chats, activeId }: { chats: AiChatSummary[]; activeId: string | null }) {
  return (
    <div data-testid="sidebar-ai-shared" className="mt-2">
      <h4
        id="ai-shared-heading"
        className="flex h-7 items-center px-2.5 font-medium text-[12px] text-muted-foreground"
      >
        Shared with me
      </h4>
      <nav aria-labelledby="ai-shared-heading" className="grid grid-cols-1 gap-px">
        {chats.map((c) => (
          <AiChatRow key={c.id} c={c} active={c.id === activeId} />
        ))}
      </nav>
    </div>
  );
}

/** Unread messages of a shared chat the member takes part in (06-08); never on the chat on screen, never on solo ones. */
export function unreadOf(c: AiChatSummary, active: boolean): number {
  return active ? 0 : (c.unreadCount ?? 0);
}

/** The unread badge (shared chats), else the "Answering" dot while an answer runs. */
function RowStatus({
  generating,
  unread,
  className,
}: {
  generating: boolean;
  unread: number;
  className?: string;
}) {
  if (unread > 0) {
    return (
      <ConversationBadge
        level="default"
        muted={false}
        unreadCount={unread}
        mentionCount={0}
        className={className}
      />
    );
  }
  if (!generating) return null;
  return (
    <span
      className={cn(
        "ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-primary",
        className && "mt-1.5 self-start",
      )}
    >
      <span className="sr-only">Answering</span>
    </span>
  );
}
