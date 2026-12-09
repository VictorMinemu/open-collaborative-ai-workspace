import type { Permission } from "@ocw/contracts";
import {
  Bot,
  Hand,
  type LucideIcon,
  MessagesSquare,
  NotebookText,
  Settings,
  SquareTerminal,
  UsersRound,
  Wallet,
} from "lucide-react";

/**
 * Primary navigation. To add a section: add ONE entry here and create `app/(app)/<href>/page.tsx`.
 * The rail, the mobile drawer and the mobile top-bar title all derive from this array.
 */
export interface NavItem {
  /** Stable id; also used for `data-testid="nav-<id>"`. */
  id: string;
  label: string;
  href: `/${string}`;
  icon: LucideIcon;
  /** Pinned to the bottom group of the rail (e.g. Settings). */
  secondary?: boolean;
  /** Shown only to callers holding this organization-scope permission (decided by the API). */
  permission?: Permission;
  /** Other path prefixes that belong to this section (e.g. a shared AI chat reads inside Chat). */
  also?: readonly `/${string}`[];
  /**
   * A live count shown with the label, only on items that declare it. The two counts are disjoint (07.5 UI-SPEC R1):
   * `pendingMemoryProposals` counts `memory.write` (07.2-13), `pendingActionApprovals` counts `tool.call` and
   * `work_zone.start`, so no request is counted twice in the nav.
   */
  badge?: "pendingMemoryProposals" | "pendingActionApprovals";
}

export const NAV_ITEMS: readonly NavItem[] = [
  { id: "chat", label: "Chat", href: "/chat", icon: MessagesSquare, also: ["/share/ai"] },
  // Phase 07.22 (D-13): every member sees who works with whom and who leads each team; no permission.
  { id: "teams", label: "Teams", href: "/teams", icon: UsersRound },
  { id: "bots", label: "Bots", href: "/bots", icon: Bot, permission: "bot.read" },
  {
    id: "memory",
    label: "Memory",
    href: "/memory",
    icon: NotebookText,
    permission: "memory.read",
    badge: "pendingMemoryProposals",
  },
  {
    id: "work-zone",
    label: "Work Zone",
    href: "/work-zone",
    icon: SquareTerminal,
    permission: "work_session.read",
  },
  {
    id: "approvals",
    label: "Approvals",
    href: "/approvals",
    icon: Hand,
    permission: "bot.read",
    badge: "pendingActionApprovals",
  },
  // Phase 07.19 (D-01, D-31): everyone with hr.read (every role by default; the HR module off denies it).
  { id: "hr", label: "HR", href: "/hr", icon: Wallet, permission: "hr.read" },
  { id: "settings", label: "Settings", href: "/settings", icon: Settings, secondary: true },
];

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

export function isActive(item: NavItem, pathname: string): boolean {
  return under(pathname, item.href) || (item.also ?? []).some((p) => under(pathname, p));
}

export function activeItem(pathname: string): NavItem | undefined {
  return NAV_ITEMS.find((i) => isActive(i, pathname));
}
