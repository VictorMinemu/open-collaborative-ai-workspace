"use client";

import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The keys a phone's keyboard lacks, above it (ADR-0203). A press never takes the focus, so the keyboard stays. */
export function KeyRow({
  ctrl,
  onKey,
  onArrow,
  onCtrl,
  onPaste,
}: {
  /** Ctrl waits for the next character. */
  ctrl: boolean;
  onKey: (data: string) => void;
  onArrow: (which: "A" | "B" | "C" | "D") => void;
  onCtrl: () => void;
  onPaste: () => void;
}) {
  const key = (name: string, label: ReactNode, press: () => void, pressed?: boolean) => (
    <button
      key={name}
      type="button"
      aria-label={name}
      aria-pressed={pressed}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={press}
      className={cn(
        "inline-flex h-11 min-w-0 flex-1 items-center justify-center rounded-md font-medium text-[13px] text-foreground outline-none transition-colors active:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 [&_svg]:size-4",
        pressed && "bg-primary text-primary-foreground active:bg-primary",
      )}
    >
      {label}
    </button>
  );
  return (
    <div
      role="toolbar"
      aria-label="Terminal keys"
      data-testid="terminal-keys"
      className="flex shrink-0 items-center gap-0.5 border-t bg-muted/40 px-1 py-0.5"
    >
      {key("Escape", "Esc", () => onKey("\x1b"))}
      {key("Tab", "Tab", () => onKey("\t"))}
      {key("Control", "Ctrl", onCtrl, ctrl)}
      {key("Left", <ArrowLeft aria-hidden />, () => onArrow("D"))}
      {key("Up", <ArrowUp aria-hidden />, () => onArrow("A"))}
      {key("Down", <ArrowDown aria-hidden />, () => onArrow("B"))}
      {key("Right", <ArrowRight aria-hidden />, () => onArrow("C"))}
      {key("Paste", <ClipboardPaste aria-hidden />, onPaste)}
    </div>
  );
}
