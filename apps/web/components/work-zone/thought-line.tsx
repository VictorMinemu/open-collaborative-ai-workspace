"use client";

import { Brain } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 07.13.1.1.6 (D-03, D-04): one thought of the agent (`assistant.thinking`), muted and clamped to two lines. Plain text
 * through React, never Markdown or HTML. A redacted thought has no text: while the turn runs it reads "Thinking",
 * once settled it shows nothing.
 */
export function ThoughtLine({ text, live, className }: { text: string; live?: boolean; className?: string }) {
  const shown = text.trim() ? text : live ? "Thinking" : "";
  if (!shown) return null;
  return (
    <p
      data-testid="thought-line"
      className={cn("flex min-w-0 items-start gap-2 text-[13.5px] text-muted-foreground", className)}
    >
      <Brain aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="line-clamp-2 min-w-0 whitespace-pre-wrap break-words">{shown}</span>
    </p>
  );
}
