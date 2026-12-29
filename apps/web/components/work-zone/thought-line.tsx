"use client";

import { Brain, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "@/lib/utils";

/** The text without the emphasis marks around a line of its own: how Codex writes a heading. */
const plain = (text: string) => text.replace(/^\*\*(.+)\*\*$/gm, "$1").trim();
const preview = (text: string) => plain(text).replace(/\s+/g, " ").slice(0, 300);

/**
 * ADR-0171: the agent's thinking, a row of its own beside the tools: "Thinking" while it is the last thing the turn
 * did, "Thought" afterwards, one line that opens to all the text the event holds. Plain text through React, never
 * Markdown or HTML. Without text (redacted or omitted thinking) it reads "Thinking" while live and is nothing after.
 */
export function ThoughtLine({
  text,
  live = false,
  defaultOpen = false,
}: {
  text: string;
  live?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const label = live ? "Thinking" : "Thought";
  const icon = <Brain aria-hidden className="size-3.5 shrink-0" />;
  if (!text.trim())
    return live ? (
      <p
        data-testid="thought-line"
        className="flex min-h-11 items-center gap-2 text-[13.5px] text-muted-foreground max-lg:-my-1.5 lg:min-h-0"
      >
        {icon}
        {label}
      </p>
    ) : null;
  return (
    <div data-testid="thought-line" className="grid min-w-0 grid-cols-[minmax(0,1fr)] max-lg:-my-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-fit min-w-0 max-w-full items-center gap-2 rounded-md py-0.5 text-left text-[13.5px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 lg:min-h-0"
      >
        {icon}
        <span className="shrink-0">{label}</span>
        {open ? null : <span className="min-w-0 truncate italic">{preview(text)}</span>}
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <p
          id={id}
          data-testid="thought-text"
          className="mt-1 ml-1.5 whitespace-pre-wrap border-l-2 pl-3.5 text-[13.5px] text-muted-foreground leading-relaxed [overflow-wrap:anywhere]"
        >
          {plain(text)}
        </p>
      ) : null}
    </div>
  );
}
