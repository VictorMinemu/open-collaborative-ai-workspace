"use client";

import type { SlashMatch } from "@/lib/slash-commands";
import { cn } from "@/lib/utils";

/**
 * 07.26 (D-11, D-35, UI-SPEC § 3): the Commands listbox above the composer of the owner's chats with their personal
 * agents, in the mention suggestions' frame (`MentionSuggestions` in composer.tsx; its heading markup is copied because
 * composer.tsx does not export it). `id` is the listbox id the textarea names in `aria-controls`; each row's DOM id is
 * `${id}-${command}` for `aria-activedescendant`. Mouse-down on a row never blurs the field.
 */
export function SlashCommandMenu({
  id,
  matches,
  active,
  onPick,
  onHover,
}: {
  id: string;
  matches: readonly SlashMatch[];
  active: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}) {
  if (matches.length === 0) return null;
  return (
    <div
      id={id}
      role="listbox"
      aria-label="Commands"
      data-testid="slash-menu"
      className="absolute inset-x-0 bottom-full z-30 mb-2 overflow-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-xl shadow-black/5 dark:shadow-black/40"
    >
      <p className="px-2.5 pt-1.5 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
        Commands
      </p>
      {matches.map((m, i) => (
        <button
          key={m.command}
          id={`${id}-${m.command}`}
          type="button"
          role="option"
          aria-selected={i === active}
          data-testid="slash-option"
          data-command={m.command}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => onHover(i)}
          onClick={() => onPick(i)}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none max-md:min-h-11",
            i === active ? "bg-accent text-accent-foreground" : "",
          )}
        >
          <span
            aria-hidden
            className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted font-semibold text-[13px] text-muted-foreground"
          >
            /
          </span>
          <span className="shrink-0 font-semibold text-[13px]">{m.name}</span>
          <span className="shrink-0 text-muted-foreground text-xs">{m.alias}</span>
          <span className="min-w-0 truncate text-muted-foreground text-xs">{m.description}</span>
        </button>
      ))}
    </div>
  );
}
