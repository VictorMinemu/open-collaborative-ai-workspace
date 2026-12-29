"use client";

import type { ConnectLanguage, Message } from "@ocw/contracts";
import { type RefObject, useCallback } from "react";
import type { LiveActivityRow } from "@/components/browser/bot-activity";
import { MessageList, type PendingMessage } from "@/components/chat/message-list";
import type { Typer } from "@/components/chat/typing";
import { Button } from "@/components/ui/button";
import { Sheet, SheetCloseButton, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { BotQueueController } from "@/lib/bot-queue-queries";
import { STAGE_COPY } from "./stage-copy";

/**
 * Phase 35 (D-03, D-05, UI-SPEC § 1.6): "View conversation", the whole interview as the chat shows it, over the stage.
 * The body is the conversation's own `MessageList` over the same hook data the stage reads (no second fetch, no fork):
 * cards are interactive as in the chat and a decision here is the same call. A side sheet from 640 px, a bottom sheet
 * below. Esc and Close return focus to the stage's "View conversation" button (`finalFocus`); "Open in the chat"
 * behaves like Exit (the row stays `running`).
 */
export function StageConversationSheet({
  open,
  onOpenChange,
  agentName,
  lang,
  wide,
  messages,
  pending,
  me,
  typers,
  live,
  queue,
  onRetry,
  onOpenInChat,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string;
  lang: ConnectLanguage;
  /** From 640 px: the side sheet. */
  wide: boolean;
  messages: Message[];
  pending: PendingMessage[];
  me: { id: string; name: string };
  typers: Typer[];
  live: LiveActivityRow[];
  queue?: BotQueueController;
  onRetry: (p: PendingMessage) => void;
  onOpenInChat: () => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const copy = STAGE_COPY[lang];
  // Opens on the latest message: the body stays pinned to its end while the list lays out (cards, images, the sheet's
  // slide-in) for its first second, unless the person scrolls first.
  const scrollToLatest = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const pin = () => {
      el.scrollTop = el.scrollHeight;
    };
    pin();
    const list = el.firstElementChild;
    const observer = typeof ResizeObserver === "undefined" || !list ? null : new ResizeObserver(pin);
    if (list) observer?.observe(list);
    const stop = () => {
      observer?.disconnect();
      el.removeEventListener("wheel", stop);
      el.removeEventListener("touchstart", stop);
    };
    el.addEventListener("wheel", stop, { passive: true });
    el.addEventListener("touchstart", stop, { passive: true });
    window.setTimeout(stop, 1000);
  }, []);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={wide ? "right" : "bottom"}
        showClose={false}
        data-testid="stage-conversation-sheet"
        {...(finalFocus ? { finalFocus } : {})}
        className={wide ? "w-full max-w-[28rem]" : "h-[85dvh] rounded-t-3xl"}
      >
        <div className="relative shrink-0 border-b px-4 py-3 pr-14">
          <SheetTitle className="truncate text-base leading-normal">
            {copy.drawerTitle.replace("{agent}", () => agentName)}
          </SheetTitle>
          <SheetDescription className="text-sm leading-normal">{copy.drawerDescription}</SheetDescription>
          <SheetCloseButton
            aria-label={copy.drawerClose}
            data-testid="stage-conversation-close"
            className="top-1.5 right-1.5 size-11 lg:top-1.5 lg:right-1.5 lg:size-11"
          />
        </div>
        <div ref={scrollToLatest} className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">
          <MessageList
            messages={messages}
            pending={pending}
            me={me}
            typers={typers}
            onRetry={onRetry}
            showThreadSummary={false}
            privateAgent
            canUnpinAny
            live={live}
            {...(queue ? { queue } : {})}
          />
        </div>
        <div className="shrink-0 border-t px-4 py-3 pb-[max(12px,env(safe-area-inset-bottom))]">
          <Button
            variant="outline"
            data-testid="stage-open-in-chat"
            onClick={onOpenInChat}
            className="w-full max-lg:h-11"
          >
            {copy.drawerOpenInChat}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
