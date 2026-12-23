import type { MeResponse, Permission } from "@ocw/contracts";
import {
  Bot,
  BotMessageSquare,
  Hand,
  LayoutGrid,
  type LucideIcon,
  MessageSquareLock,
  MessagesSquare,
  NotebookText,
  Puzzle,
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
  /** Keep the main workspace destinations above the collapsible Tools group. */
  primary?: boolean;
  /** Shown only to callers holding this organization-scope permission (decided by the API). */
  permission?: Permission;
  anyOf?: readonly Permission[];
  /** Other path prefixes that belong to this section (e.g. a shared AI chat reads inside Chat). */
  also?: readonly `/${string}`[];
  /**
   * A live count shown with the label, only on items that declare it. The two approval counts are disjoint (07.5
   * UI-SPEC R1): `pendingMemoryProposals` counts `memory.write` (07.2-13), `pendingActionApprovals` counts `tool.call`
   * and `work_zone.start`, so no request is counted twice in the nav. `agentUnreadChats` counts the person's agent
   * chats with something unread (07.23 U-9: the unread signal the personal-bot DM had in the Chat sidebar).
   */
  badge?: "pendingMemoryProposals" | "pendingActionApprovals" | "agentUnreadChats";
  /**
   * A dot on the icon beside the badge, never in its place (07.24 D-01, D-04; UI-SPEC § 4.3): `agentNeedsYou` shows
   * while the person's Approvals inbox holds anything (decisions and questions waiting for them, from any agent).
   */
  dot?: "agentNeedsYou";
  /**
   * Shown only when this answers true for the signed-in member (decided from `/me` on the first paint, so the entry
   * never flashes in or out). The rail, the drawer and the top-bar title filter by it.
   */
  visible?: (me: MeResponse) => boolean;
}

/**
 * The Agent entry is hidden exactly when the organization allows no personal agents and the person has none (07.23
 * D-01, R1). Without the summary (an older API) it shows: the section explains itself.
 */
const hasOrMayHaveAgent = (me: MeResponse) =>
  !me.personalAgents || me.personalAgents.max > 0 || me.personalAgents.count > 0;

export const NAV_ITEMS: readonly NavItem[] = [
  { id: "chat", primary: true, label: "Chat", href: "/chat", icon: MessagesSquare, also: ["/share/ai"] },
  // Phase 07.23 (D-01): the member's personal agents and their chats, right after Chat; no permission (the API decides
  // what each route answers), hidden by `visible` only.
  {
    id: "agent",
    primary: true,
    label: "Agent",
    href: "/agent",
    icon: BotMessageSquare,
    badge: "agentUnreadChats",
    dot: "agentNeedsYou",
    visible: hasOrMayHaveAgent,
  },
  {
    id: "work-zone",
    primary: true,
    label: "Work Zone",
    href: "/work-zone",
    icon: SquareTerminal,
    permission: "work_session.read",
  },
  {
    id: "mini-apps",
    primary: true,
    label: "Mini apps",
    href: "/mini-apps",
    icon: LayoutGrid,
    permission: "mini_app.use",
  },
  // Skills leads Tools, with no badge (offers arrive as notices). The
  // Skills module deny removes `skill.use` at organization scope, so the entry hides with the module (MeResponse has no
  // module field; the permission is the established gate).
  { id: "skills", label: "Skills", href: "/skills", icon: Puzzle, permission: "skill.use" },
  // Phase 07.22 (D-13): every member sees who works with whom and who leads each team; no permission.
  { id: "teams", label: "Teams", href: "/teams", icon: UsersRound },
  {
    id: "messaging",
    label: "Messaging",
    href: "/messaging",
    icon: MessageSquareLock,
    anyOf: ["messaging.assign", "messaging.read"],
  },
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

/** Whether the member sees this entry (its `visible` rule; entries without one always show). */
export function isVisible(item: NavItem, me: MeResponse): boolean {
  return item.visible ? item.visible(me) : true;
}

/** "Agent, 3 unread chats" · "Agent, 1 unread chat" (07.23 UI-SPEC § Accessibility, nav entry); 99+ like the badge. */
export function agentUnreadLabel(label: string, n: number): string {
  if (n <= 0) return label;
  return `${label}, ${n > 99 ? "99+" : String(n)} unread ${n === 1 ? "chat" : "chats"}`;
}

/**
 * The Agent entry's name with its dot (07.24 D-01; UI-SPEC § 4.3): "Agent, 3 unread chats, 2 waiting for you" ·
 * "Agent, 1 waiting for you" · the unread name alone with nothing waiting; each count 99+ like the badge.
 */
export function agentNavName(label: string, unread: number, waiting: number): string {
  const name = agentUnreadLabel(label, unread);
  if (waiting <= 0) return name;
  return `${name}, ${waiting > 99 ? "99+" : String(waiting)} waiting for you`;
}
