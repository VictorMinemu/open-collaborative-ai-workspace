"use client";

import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import { ConversationBadge } from "@/components/chat/conversation-badge";
import { AGENT_ROW_LINK_CLASS, agentRowClass } from "./agent-chat-row";

/** One shortcut above the chat list (UI-SPEC § 4.2): an icon tile, a label and an optional count, linking to its page. */
export interface AgentFixedEntry {
  id: string;
  label: string;
  icon: LucideIcon;
  href: string;
  count?: number;
  testId: string;
}

/**
 * The list's shortcuts (D-11, A4): empty in 07.23. Group 2 adds Approvals, Notices, Scheduled tasks, Follow-ups and
 * Missions here, in that order, each when its plan ships it, without restructuring the list.
 */
export const AGENT_FIXED_ENTRIES: readonly AgentFixedEntry[] = [];

/**
 * The fixed-entries slot between New chat and Pinned (UI-SPEC § 4.2). With no entry it renders nothing: no reserved gap,
 * no divider (N2). Otherwise a "Shortcuts" nav of rows with a chat row's height and padding, then a divider.
 */
export function FixedEntries({ entries = AGENT_FIXED_ENTRIES }: { entries?: readonly AgentFixedEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <>
      <nav aria-label="Shortcuts" data-testid="agent-fixed-entries" className="mt-2 grid gap-px">
        {entries.map((e) => {
          const Icon = e.icon;
          const count = e.count ?? 0;
          return (
            <div key={e.id} className={agentRowClass(false)}>
              <Link
                href={e.href}
                data-testid={e.testId}
                aria-label={count > 0 ? `${e.label}, ${count}` : e.label}
                className={AGENT_ROW_LINK_CLASS}
              >
                <span
                  aria-hidden
                  className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted"
                >
                  <Icon className="size-3.5 text-muted-foreground" />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-[14px] leading-5">{e.label}</span>
                {count > 0 ? (
                  <ConversationBadge level="all" muted={false} unreadCount={count} mentionCount={0} />
                ) : null}
              </Link>
            </div>
          );
        })}
      </nav>
      <div aria-hidden className="mx-2.5 my-2 border-b" />
    </>
  );
}
