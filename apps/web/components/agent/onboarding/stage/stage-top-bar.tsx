"use client";

import { MessageSquareText, X } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/ui/button";

/**
 * Phase 35 (UI-SPEC § 1.2): the stage's own chrome, sticky at its top. Exit on the left (the row stays `running`; the
 * chat shows the strip with its resume link), the agent's name in the centre as plain text, "View conversation" on the
 * right (icon only below 640, the same accessible name), and the unlabelled progress line as the bar's last child on
 * its bottom edge. Every control is a 44 px target below 1024.
 */
export function StageTopBar({
  agentName,
  exitText,
  exitLabel,
  onExit,
  conversationText,
  onOpenConversation,
  conversationOpen,
  conversationRef,
  progress,
}: {
  agentName: string;
  exitText: string;
  exitLabel: string;
  onExit: () => void;
  conversationText: string;
  /** Null while the conversation is not read yet: the button shows, disabled, so nothing moves when it arrives. */
  onOpenConversation: (() => void) | null;
  conversationOpen: boolean;
  /** Focus returns here when the drawer closes. */
  conversationRef?: Ref<HTMLButtonElement>;
  progress: ReactNode;
}) {
  return (
    <header
      data-testid="stage-top-bar"
      className="sticky top-0 z-10 grid h-12 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-white/60 border-b bg-(--fog-panel) px-2 sm:h-14 sm:px-4 dark:border-white/10"
    >
      <div className="flex justify-start">
        <Button
          variant="ghost"
          data-testid="stage-exit"
          aria-label={exitLabel}
          onClick={onExit}
          className="h-11 gap-1.5 px-3 text-muted-foreground hover:text-foreground lg:h-9"
        >
          <X className="size-4" aria-hidden="true" />
          {exitText}
        </Button>
      </div>
      <p className="max-w-[40vw] truncate text-center font-semibold text-sm">{agentName}</p>
      <div className="flex justify-end">
        <Button
          ref={conversationRef}
          variant="ghost"
          data-testid="stage-conversation"
          aria-label={conversationText}
          aria-haspopup="dialog"
          aria-expanded={conversationOpen}
          disabled={onOpenConversation === null}
          onClick={onOpenConversation ?? undefined}
          className="size-11 gap-1.5 px-0 text-muted-foreground hover:text-foreground motion-reduce:transition-none sm:w-auto sm:px-3 lg:h-9"
        >
          <MessageSquareText className="size-4" aria-hidden="true" />
          <span className="max-sm:hidden">{conversationText}</span>
        </Button>
      </div>
      {progress}
    </header>
  );
}
