"use client";

import { AGENT_CHAT_EMOJI, type AgentChatEmojiKey } from "@ocw/contracts";
import { type KeyboardEvent, type ReactElement, type RefObject, useEffect, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { cn } from "@/lib/utils";
import { AgentChatGlyph } from "./agent-emoji-tile";

/**
 * The chat emoji picker (07.23 D-04, UI-SPEC § 6): the closed 25-emoji grid of `AGENT_CHAT_EMOJI`, five per row, as a
 * popover anchored to its trigger from 640 px and a bottom sheet below. A listbox with roving focus: opening focuses
 * the current emoji, ←/→ move by one (wrapping rows), ↑/↓ by a row, Home/End to the ends; Enter, Space or a tap picks
 * and closes (focus returns to the trigger), Escape closes without a change. Only keys of the closed list can be
 * picked, and the API validates them again (T-07.23-23-01).
 */

export const EMOJI_GRID_COLUMNS = 5;
const COUNT = AGENT_CHAT_EMOJI.length;

/** Where a navigation key moves the grid's focus from `index`; null for any other key. The edges hold. */
export function emojiGridMove(index: number, key: string): number | null {
  const last = COUNT - 1;
  switch (key) {
    case "ArrowRight":
      return Math.min(last, index + 1);
    case "ArrowLeft":
      return Math.max(0, index - 1);
    case "ArrowDown":
      return index + EMOJI_GRID_COLUMNS <= last ? index + EMOJI_GRID_COLUMNS : index;
    case "ArrowUp":
      return index - EMOJI_GRID_COLUMNS >= 0 ? index - EMOJI_GRID_COLUMNS : index;
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}

/** One key on the grid focused at `index`: move, pick, close, or nothing (false: the key passes through). */
export function applyEmojiGridKey(
  key: string,
  index: number,
  handlers: { move: (index: number) => void; pick: (key: AgentChatEmojiKey) => void; close: () => void },
): boolean {
  const to = emojiGridMove(index, key);
  if (to !== null) {
    handlers.move(to);
    return true;
  }
  if (key === "Enter" || key === " ") {
    const emoji = AGENT_CHAT_EMOJI[index];
    if (emoji) handlers.pick(emoji.key);
    return true;
  }
  if (key === "Escape") {
    handlers.close();
    return true;
  }
  return false;
}

/** What a pick and Escape do: both close; a pick of another emoji saves it (the current one has nothing to save). */
export function emojiPickerActions({
  value,
  onPick,
  onOpenChange,
}: {
  value: string;
  onPick: (key: AgentChatEmojiKey) => void;
  onOpenChange: (open: boolean) => void;
}) {
  return {
    pick(key: AgentChatEmojiKey) {
      onOpenChange(false);
      if (key !== value) onPick(key);
    },
    close() {
      onOpenChange(false);
    },
  };
}

function indexOf(value: string): number {
  const i = AGENT_CHAT_EMOJI.findIndex((e) => e.key === value);
  return i < 0 ? 0 : i;
}

/**
 * The grid itself: a listbox of 25 options, the current one selected and the one
 * tab stop.
 */
export function AgentEmojiGrid({
  value,
  onPick,
  onClose,
  sheet = false,
  selectedRef,
}: {
  value: string;
  onPick: (key: AgentChatEmojiKey) => void;
  onClose?: () => void;
  /** The bottom sheet's wider gap. */
  sheet?: boolean;
  /** Receives the selected option, so the surface can focus it on open. */
  selectedRef?: RefObject<HTMLButtonElement | null>;
}) {
  const selected = indexOf(value);
  const [active, setActive] = useState(selected);
  const options = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const handled = applyEmojiGridKey(e.key, active, {
      move: (i) => {
        setActive(i);
        options.current[i]?.focus();
      },
      pick: onPick,
      close: () => onClose?.(),
    });
    // Also cancels the button's own Enter/Space click, so a key picks once.
    if (handled) e.preventDefault();
  };

  return (
    <div
      role="listbox"
      aria-label="Chat icon"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={cn("grid grid-cols-5 outline-none", sheet ? "gap-2" : "gap-1")}
    >
      {AGENT_CHAT_EMOJI.map((e, i) => {
        const isSelected = i === selected;
        return (
          <button
            key={e.key}
            ref={(el) => {
              options.current[i] = el;
              if (isSelected && selectedRef) selectedRef.current = el;
            }}
            type="button"
            role="option"
            aria-selected={isSelected}
            aria-label={e.label}
            title={e.label}
            tabIndex={i === active ? 0 : -1}
            data-testid="agent-emoji-option"
            data-key={e.key}
            onFocus={() => setActive(i)}
            onClick={() => onPick(e.key)}
            className={cn(
              "flex size-10 items-center justify-center rounded-lg text-[17px] leading-none outline-none transition-[background-color,box-shadow] hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:size-11",
              isSelected
                ? "bg-brand-soft text-brand-soft-foreground ring-1 ring-primary/40"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span aria-hidden>
              <AgentChatGlyph emoji={e.key} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The picker around the grid, controlled by the caller (the header tile, the Change icon menu item, the row menu). A
 * pick closes it and calls `onPick` with a key different from `value`; the caller saves it optimistically and toasts
 * "Couldn't change the icon" when the API refuses (the old emoji returns).
 *
 * The header gives a `trigger` (its emoji tile): the popover anchors to it and focus returns to it. A list row has no
 * trigger of its own (its emoji sits inside the row's link): it gives the emoji as `anchor` and its options button as
 * `finalFocus` (UI-SPEC § 6, plan 28).
 */
export function AgentEmojiPicker({
  value,
  onPick,
  open,
  onOpenChange,
  trigger,
  anchor,
  finalFocus,
  testId = "agent-emoji-picker",
}: {
  value: string;
  onPick: (key: AgentChatEmojiKey) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The element that opens the picker: the popover anchors to it and focus returns to it on close. */
  trigger?: ReactElement | undefined;
  /** Without a trigger: the element the popover anchors to. */
  anchor?: RefObject<Element | null> | undefined;
  /** Without a trigger: where focus returns on close. */
  finalFocus?: RefObject<HTMLElement | null> | undefined;
  testId?: string;
}) {
  const sheet = useSheetSurface();
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  // A key repeat or a double tap must not save twice: one pick per opening.
  const picked = useRef(false);
  useEffect(() => {
    if (open) picked.current = false;
  }, [open]);
  const actions = emojiPickerActions({
    value,
    onPick: (key) => {
      if (picked.current) return;
      picked.current = true;
      onPick(key);
    },
    onOpenChange,
  });
  const grid = (
    <AgentEmojiGrid
      value={value}
      onPick={actions.pick}
      onClose={actions.close}
      sheet={sheet}
      selectedRef={selectedRef}
    />
  );

  if (sheet) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        {trigger ? <SheetTrigger render={trigger} /> : null}
        <SheetContent
          side="bottom"
          data-testid={testId}
          data-surface="sheet"
          initialFocus={selectedRef}
          {...(finalFocus ? { finalFocus } : {})}
          className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden />
          <SheetTitle className="px-5 pt-3 pr-12 pb-2 font-semibold text-[15px]">Choose an icon</SheetTitle>
          <div className="flex justify-center px-4 pb-1">{grid}</div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {trigger ? <PopoverTrigger render={trigger} /> : null}
      <PopoverContent
        side="bottom"
        align="start"
        anchor={anchor}
        data-testid={testId}
        data-surface="popover"
        initialFocus={selectedRef}
        {...(finalFocus ? { finalFocus } : {})}
        className="w-auto p-2"
      >
        <PopoverTitle className="sr-only">Choose an icon</PopoverTitle>
        {grid}
      </PopoverContent>
    </Popover>
  );
}
