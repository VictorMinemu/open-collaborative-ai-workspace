"use client";

import {
  Activity,
  CalendarClock,
  CalendarDays,
  ChartNoAxesColumn,
  ChevronDown,
  FolderClosed,
  Inbox,
  ListChecks,
  type LucideIcon,
  MessageCircle,
  MessageSquareLock,
  Target,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useState } from "react";
import { ConversationBadge } from "@/components/chat/conversation-badge";
import { usePersonalStatus } from "@/components/messaging/personal/api";
import { filesPath } from "@/lib/file-refs";
import { useInboxTotal } from "@/lib/inbox-queries";
import { hasMyPulse, useMyPulse } from "@/lib/my-pulse-queries";
import { agentRowClass } from "./agent-chat-row";
import {
  approvalsPath,
  followUpsPath,
  meetingsPath,
  missionsPath,
  publicRepliesPath,
  pulsePath,
  scheduledPath,
  usagePath,
  whatsappEntryVisible,
  whatsappPath,
} from "./model";

/** One shortcut above the chat list (UI-SPEC § 1): an icon tile, a label and an optional count, linking to its page. */
export interface AgentFixedEntry {
  id: string;
  label: string;
  icon: LucideIcon;
  href: string;
  count?: number;
  /** What the count means, for the accessible name: "Pending, 3 waiting for you". */
  countWords?: string;
  /** The row of the page being shown: the active surface and `aria-current="page"`. */
  active: boolean;
  testId: string;
}

/** Notices still resolve from existing links. The list only counts outstanding decisions. */
export function useAgentFixedEntries(agentId: string | null): readonly AgentFixedEntry[] {
  const pathname = usePathname();
  const approvals = useInboxTotal();
  // Phase 34 (UI-SPEC § 4.1): the member's own WhatsApp page, after Follow-ups, while it is on or a link is left.
  const whatsapp = whatsappEntryVisible(usePersonalStatus().data);
  // ADR-0198: nothing of it is shown until the company is known to have it.
  const pulse = hasMyPulse(useMyPulse(agentId).data);
  return [
    {
      id: "approvals",
      label: "Pending",
      icon: Inbox,
      href: approvalsPath,
      count: approvals,
      countWords: "waiting for you",
      active: pathname === approvalsPath,
      testId: "agent-entry-approvals",
    },
    ...(agentId
      ? [
          {
            id: "files",
            label: "Docs",
            icon: FolderClosed,
            href: filesPath(agentId),
            active: isEntryPath(pathname, filesPath(agentId)),
            testId: "agent-entry-files",
          },
          {
            id: "scheduled",
            label: "Jobs",
            icon: CalendarClock,
            href: scheduledPath(agentId),
            active: pathname === scheduledPath(agentId),
            testId: "agent-entry-scheduled",
          },
          ...(pulse
            ? [
                {
                  id: "pulse",
                  label: "Pulse",
                  icon: Activity,
                  href: pulsePath(agentId),
                  active: pathname === pulsePath(agentId),
                  testId: "agent-entry-pulse",
                },
              ]
            : []),
        ]
      : []),
    {
      id: "meetings",
      label: "Meetings",
      icon: CalendarDays,
      href: meetingsPath(),
      active: isEntryPath(pathname, meetingsPath()),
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
            id: "follow-ups",
            label: "Follow-ups",
            icon: ListChecks,
            href: followUpsPath(agentId),
            active: isEntryPath(pathname, followUpsPath(agentId)),
            testId: "agent-entry-follow-ups",
          },
          ...(whatsapp
            ? [
                {
                  id: "whatsapp",
                  label: "WhatsApp",
                  icon: MessageCircle,
                  href: whatsappPath(agentId),
                  active: pathname === whatsappPath(agentId),
                  testId: "agent-entry-whatsapp",
                },
              ]
            : []),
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

/** "Pending, 3 waiting for you"; the label alone at 0 (the visual count is hidden from assistive technology). */
export function fixedEntryName(e: Pick<AgentFixedEntry, "label" | "count" | "countWords">): string {
  const count = e.count ?? 0;
  if (count <= 0) return e.label;
  return e.countWords ? `${e.label}, ${count} ${e.countWords}` : `${e.label}, ${count}`;
}

const PRIMARY = new Set(["approvals", "files"]);

function Shortcut({ entry }: { entry: AgentFixedEntry }) {
  const Icon = entry.icon;
  const count = entry.count ?? 0;
  return (
    <div className={agentRowClass(entry.active)}>
      <Link
        href={entry.href}
        data-testid={entry.testId}
        data-agent-entry={entry.id}
        aria-label={fixedEntryName(entry)}
        aria-current={entry.active ? "page" : undefined}
        className="flex min-h-9 min-w-0 flex-1 scroll-my-1 items-center gap-1.5 rounded-lg pl-2 pr-1 py-1 text-[13px] @max-[16rem]/shortcuts:gap-1 @max-[16rem]/shortcuts:pl-1.5 @max-[16rem]/shortcuts:text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
      >
        <Icon
          aria-hidden
          className={
            entry.active
              ? "size-4 shrink-0 text-primary"
              : "size-4 shrink-0 text-muted-foreground group-hover/row:text-foreground"
          }
          strokeWidth={1.8}
        />
        <span className="min-w-0 leading-5 max-lg:whitespace-normal [overflow-wrap:anywhere]">
          {entry.label}
        </span>
        {count > 0 ? (
          <span aria-hidden className="ml-auto flex shrink-0">
            <ConversationBadge
              level="all"
              muted={false}
              unreadCount={count}
              mentionCount={0}
              className="px-1"
            />
          </span>
        ) : null}
      </Link>
    </div>
  );
}

/** Keep Pending and Docs above the full-width Tools disclosure. Open Tools on a direct visit to a nested page. */
export function FixedEntries({
  entries,
  returnTarget,
}: {
  entries: readonly AgentFixedEntry[];
  returnTarget?: string | undefined;
}) {
  if (!entries.length) return null;
  const primary = entries.filter((e) => PRIMARY.has(e.id));
  const more = entries.filter((e) => !PRIMARY.has(e.id));
  const selected = more.find((e) => e.active);
  return (
    <>
      <nav
        aria-label="Shortcuts"
        data-testid="agent-fixed-entries"
        className={`@container/shortcuts mt-2 grid gap-0.5 ${primary.length > 1 ? "grid-cols-[1.1fr_1fr]" : "grid-cols-1"}`}
      >
        {primary.map((entry) => (
          <Shortcut key={entry.id} entry={entry} />
        ))}
        {more.length > 0 ? (
          <Tools
            key={selected?.id ?? "closed"}
            entries={more}
            initialOpen={!!selected || more.some((entry) => entry.testId === returnTarget)}
          />
        ) : null}
      </nav>
      <div aria-hidden className="mx-2.5 my-2 border-b" />
    </>
  );
}

function Tools({ entries, initialOpen }: { entries: readonly AgentFixedEntry[]; initialOpen: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const id = useId();
  return (
    <>
      <button
        type="button"
        data-testid="agent-more-tools"
        aria-expanded={open}
        aria-controls={id}
        className="group col-span-full flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-[13px] @max-[16rem]/shortcuts:gap-1 @max-[16rem]/shortcuts:pl-1.5 @max-[16rem]/shortcuts:text-xs text-muted-foreground outline-none hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDown
          aria-hidden
          className="size-4 -rotate-90 group-aria-expanded:rotate-0 motion-safe:transition-transform motion-safe:duration-150"
        />
        Tools
      </button>
      <div id={id} className="col-span-full ml-4 border-l pl-1.5" hidden={!open}>
        {entries.map((entry) => (
          <Shortcut key={entry.id} entry={entry} />
        ))}
      </div>
    </>
  );
}
