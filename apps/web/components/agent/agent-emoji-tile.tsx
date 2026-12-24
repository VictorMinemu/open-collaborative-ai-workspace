"use client";

import type { AgentChatEmojiKey } from "@ocw/contracts";
import {
  AlarmClock,
  Bell,
  Brain,
  Bug,
  CalendarDays,
  ChartSpline,
  CircleCheck,
  Globe,
  Handshake,
  Inbox,
  Laptop,
  LibraryBig,
  Lightbulb,
  type LucideIcon,
  Mail,
  MessageSquareText,
  NotebookPen,
  Package,
  Palette,
  Rocket,
  Search,
  Sparkles,
  Target,
  Users,
  Wallet,
  Wrench,
} from "lucide-react";
import type { ComponentProps, CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { agentColorVar } from "./model";

// Preserve the stored keys. Only these individually imported SVGs belong to the picker.
const CHAT_ICONS = {
  chat: MessageSquareText,
  sparkles: Sparkles,
  calendar: CalendarDays,
  alarm: AlarmClock,
  target: Target,
  laptop: Laptop,
  bell: Bell,
  rocket: Rocket,
  idea: Lightbulb,
  memo: NotebookPen,
  books: LibraryBig,
  check: CircleCheck,
  chart: ChartSpline,
  money: Wallet,
  email: Mail,
  search: Search,
  wrench: Wrench,
  bug: Bug,
  globe: Globe,
  people: Users,
  handshake: Handshake,
  package: Package,
  brain: Brain,
  art: Palette,
  inbox: Inbox,
} satisfies Record<AgentChatEmojiKey, LucideIcon>;

export function AgentChatGlyph({ emoji }: { emoji: string }) {
  const key = Object.hasOwn(CHAT_ICONS, emoji) ? (emoji as AgentChatEmojiKey) : "chat";
  const Icon = CHAT_ICONS[key];
  return <Icon aria-hidden data-chat-icon={key} className="size-[1.1em]" strokeWidth={1.8} />;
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
 * The caller names it ("Change icon") and makes it the picker's trigger; `ref` and the trigger props pass through.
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
