"use client";

import {
  Bell,
  CalendarClock,
  CalendarDays,
  ChartNoAxesColumn,
  Files,
  Hand,
  ListChecks,
  type LucideIcon,
  MessageSquareLock,
  Target,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConversationBadge } from "@/components/chat/conversation-badge";
import { filesPath } from "@/lib/file-refs";
import { useInboxTotal } from "@/lib/inbox-queries";
import { useNoticeCount, useNoticeLiveUpdates } from "@/lib/notice-queries";
import { AGENT_ROW_LINK_CLASS, agentRowClass } from "./agent-chat-row";
import {
  approvalsPath,
  followUpsPath,
  meetingsPath,
  missionsPath,
  noticesPath,
  publicRepliesPath,
  scheduledPath,
  usagePath,
} from "./model";

/** One shortcut above the chat list (UI-SPEC § 1): an icon tile, a label and an optional count, linking to its page. */
export interface AgentFixedEntry {
  id: string;
  label: string;
  icon: LucideIcon;
  href: string;
  count?: number;
  /** What the count means, for the accessible name: "Approvals, 3 waiting for you". */
  countWords?: string;
  /** The row of the page being shown: the active surface and `aria-current="page"`. */
  active: boolean;
  testId: string;
}

/**
 * The list's shortcuts (07.24 D-01, D-05, D-20; UI-SPEC § 1), in the 07.23 § 4.2 order: Approvals, then Notices (the
 * open notices not seen yet, kept live from the person's `user:` topic), then Scheduled and 07.25's Files (D-01; no count
 * on either: nothing waits for the person, N2); Follow-ups and Missions follow Files without restructuring
 * the list. `agentId` is the list's agent: Scheduled and Files are that agent's pages, so they show only with one
 * (Approvals and Notices are viewer-wide). A row is active when the page it opens is the one shown; Files also on every
 * deeper Files route (a root, a folder, a file).
 */
export function useAgentFixedEntries(agentId: string | null): readonly AgentFixedEntry[] {
  const pathname = usePathname();
  const approvals = useInboxTotal();
  useNoticeLiveUpdates();
  const notices = useNoticeCount().data?.unseen ?? 0;
  return [
    {
      id: "approvals",
      label: "Approvals",
      icon: Hand,
      href: approvalsPath,
      count: approvals,
      countWords: "waiting for you",
      active: pathname === approvalsPath,
      testId: "agent-entry-approvals",
    },
    {
      id: "notices",
      label: "Notices",
      icon: Bell,
      href: noticesPath,
      count: notices,
      countWords: "new",
      active: pathname === noticesPath,
      testId: "agent-entry-notices",
    },
    {
      id: "meetings",
      label: "Meetings",
      icon: CalendarDays,
      href: meetingsPath(),
      active: pathname === meetingsPath() || pathname.startsWith(meetingsPath() + "/"),
      testId: "agent-entry-meetings",
    },
    {
      id: "usage",
      label: "Your usage",
      icon: ChartNoAxesColumn,
      href: usagePath,
      active: pathname === usagePath,
      testId: "agent-entry-usage",
    },
    ...(agentId
      ? [
          {
            id: "scheduled",
            label: "Scheduled",
            icon: CalendarClock,
            href: scheduledPath(agentId),
            active: pathname === scheduledPath(agentId),
            testId: "agent-entry-scheduled",
          },
          {
            id: "files",
            label: "Files",
            icon: Files,
            href: filesPath(agentId),
            active: isEntryPath(pathname, filesPath(agentId)),
            testId: "agent-entry-files",
          },
          {
            id: "follow-ups",
            label: "Follow-ups",
            icon: ListChecks,
            href: followUpsPath(agentId),
            active: isEntryPath(pathname, followUpsPath(agentId)),
            testId: "agent-entry-follow-ups",
          },
          {
            id: "missions",
            label: "Missions",
            icon: Target,
            href: missionsPath(agentId),
            active: isEntryPath(pathname, missionsPath(agentId)),
            testId: "agent-entry-missions",
          },
          {
            id: "public-replies",
            label: "Public replies",
            icon: MessageSquareLock,
            href: publicRepliesPath,
            active: pathname === publicRepliesPath,
            testId: "agent-entry-public-replies",
          },
        ]
      : []),
  ];
}

/** Viewer-wide pages remain reachable before a first personal agent exists. */
export function ViewerShortcuts() {
  const entries = useAgentFixedEntries(null);
  return (
    <div className="mx-auto w-full max-w-3xl px-3">
      <FixedEntries entries={entries} />
    </div>
  );
}

/** The Files page or anything under it (`/agent/<id>/files/…`), never a sibling that only starts with the same text. */
const isEntryPath = (pathname: string, href: string) => pathname === href || pathname.startsWith(`${href}/`);

/** "Approvals, 3 waiting for you"; the label alone at 0 (the visual count is hidden from assistive technology). */
export function fixedEntryName(e: Pick<AgentFixedEntry, "label" | "count" | "countWords">): string {
  const count = e.count ?? 0;
  if (count <= 0) return e.label;
  return e.countWords ? `${e.label}, ${count} ${e.countWords}` : `${e.label}, ${count}`;
}

/**
 * The fixed-entries slot between New chat and Pinned (UI-SPEC § 1, 07.23 § 4.2). With no entry it renders nothing: no
 * reserved gap, no divider (N2). Otherwise a "Shortcuts" nav of rows with a chat row's height and padding, then a
 * divider. The count is a `ConversationBadge` ("99+" past 99) hidden from assistive technology: the link's name says it.
 */
export function FixedEntries({ entries }: { entries: readonly AgentFixedEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <>
      <nav aria-label="Shortcuts" data-testid="agent-fixed-entries" className="mt-2 grid gap-px">
        {entries.map((e) => {
          const Icon = e.icon;
          const count = e.count ?? 0;
          return (
            <div key={e.id} className={agentRowClass(e.active)}>
              <Link
                href={e.href}
                data-testid={e.testId}
                data-agent-entry={e.id}
                aria-label={fixedEntryName(e)}
                aria-current={e.active ? "page" : undefined}
                className={AGENT_ROW_LINK_CLASS}
              >
                <span
                  aria-hidden
                  className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted"
                >
                  <Icon className="size-3.5 text-muted-foreground" />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-[14px] leading-5 max-lg:whitespace-normal max-lg:[overflow-wrap:anywhere]">
                  {e.label}
                </span>
                {count > 0 ? (
                  <span aria-hidden className="ml-auto flex shrink-0">
                    <ConversationBadge level="all" muted={false} unreadCount={count} mentionCount={0} />
                  </span>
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
