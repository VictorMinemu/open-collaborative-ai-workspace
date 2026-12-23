"use client";

import { agentChatEmojiGlyph } from "@ocw/contracts";
import { MessageSquareText } from "lucide-react";
import type { ComponentProps, CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { agentColorVar } from "./model";

/**
 * A chat's emoji as a tile (07.23 D-04, UI-SPEC § 4.3, § 5.1). Rows show it untinted (`row`: a column of tinted tiles
 * would be colour noise, U-7); the chat header shows it on the agent's soft colour (`header`). The emoji is stored as a
 * key of the closed list; an unknown key shows the chat glyph.
 */

export function AgentChatGlyph({ emoji }: { emoji: string }) {
  return emoji === "chat" ? (
    <MessageSquareText aria-hidden className="size-[1.1em]" strokeWidth={1.75} />
  ) : (
    agentChatEmojiGlyph(emoji)
  );
}

const SIZE = {
  row: "size-6 rounded-md text-[15px]",
  header: "size-8 rounded-lg text-[18px]",
} as const;

export type AgentEmojiTileSize = keyof typeof SIZE;

function tint(color: string | null | undefined, tinted: boolean): CSSProperties | undefined {
  return tinted && color ? { backgroundColor: agentColorVar(color, "soft") } : undefined;
}

/** The emoji tile as decoration (a row's emoji, the New chat header's tile). */
export function AgentEmojiTile({
  emoji,
  size,
  color,
  tinted = false,
  className,
}: {
  emoji: string;
  size: AgentEmojiTileSize;
  /** The agent's colour key; used only when `tinted`. */
  color?: string | null;
  tinted?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("flex shrink-0 items-center justify-center leading-none", SIZE[size], className)}
      style={tint(color, tinted)}
    >
      <AgentChatGlyph emoji={emoji} />
    </span>
  );
}

/**
 * The header's emoji tile as a button (UI-SPEC § 5.1): the agent's soft colour, 32 px on a desktop and 44 px below 1024.
 * The caller names it ("Change emoji") and makes it the picker's trigger; `ref` and the trigger props pass through.
 */
export function AgentEmojiTileButton({
  emoji,
  color,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children" | "color"> & { emoji: string; color: string }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "flex shrink-0 items-center justify-center leading-none outline-none transition-[box-shadow,filter] hover:brightness-95 focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:ring-1 data-popup-open:ring-primary/40 max-lg:size-11 dark:hover:brightness-110",
        SIZE.header,
        className,
      )}
      style={tint(color, true)}
    >
      <span aria-hidden>
        <AgentChatGlyph emoji={emoji} />
      </span>
    </button>
  );
}
