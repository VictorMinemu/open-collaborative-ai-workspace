"use client";

import type { MeResponse } from "@ocw/contracts";
import { ChevronDown, Ellipsis } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { useAgentUnreadChats } from "@/lib/agent-queries";
import {
  countLabel,
  pendingLabel,
  toReviewLabel,
  usePendingActionApprovalCount,
  usePendingApprovalCount,
} from "@/lib/approval-queries";
import { useAgentNeedsYou } from "@/lib/inbox-queries";
import { usePermissionCheck } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { agentNavName, agentUnreadLabel, isActive, isVisible, NAV_ITEMS, type NavItem } from "./nav";
import { useShellPrefs } from "./shell-context";

/** The count of a nav item that declares a badge (07.2-13, 07.5, 07.23): live, `Badge brand`, hidden at 0. */
export function useNavCount(item: NavItem): number {
  const memory = usePendingApprovalCount(item.badge === "pendingMemoryProposals");
  const actions = usePendingActionApprovalCount(item.badge === "pendingActionApprovals");
  const agentChats = useAgentUnreadChats(item.badge === "agentUnreadChats");
  return item.badge === "pendingActionApprovals"
    ? actions
    : item.badge === "pendingMemoryProposals"
      ? memory
      : item.badge === "agentUnreadChats"
        ? agentChats
        : 0;
}

/**
 * "Memory, 3 proposals to review" (07.2-13) · "Approvals, 2 to review" (07.5 UI-SPEC "Nav badge") · "Agent, 3 unread
 * chats" (07.23 UI-SPEC § Accessibility).
 */
export const countedName = (item: NavItem, n: number) =>
  item.badge === "pendingActionApprovals"
    ? toReviewLabel(item.label, n)
    : item.badge === "agentUnreadChats"
      ? agentUnreadLabel(item.label, n)
      : pendingLabel(item.label, n);

/**
 * A counted entry's name with its dot: the Agent entry says what is unread and what waits for the person (07.24
 * UI-SPEC § 4.3); every other entry keeps `countedName`.
 */
const linkName = (item: NavItem, count: number, waiting: number) =>
  item.dot === "agentNeedsYou" ? agentNavName(item.label, count, waiting) : countedName(item, count);

type NavLinkProps = { folded?: boolean; item: NavItem; collapsed: boolean; onNavigate?: () => void };

function NavLink(props: NavLinkProps) {
  return props.item.badge || props.item.dot ? (
    <CountedNavLink {...props} />
  ) : (
    <NavLinkView {...props} count={0} waiting={0} />
  );
}

function CountedNavLink(props: NavLinkProps) {
  const count = useNavCount(props.item);
  return props.item.dot ? (
    <WaitingNavLink {...props} count={count} />
  ) : (
    <NavLinkView {...props} count={count} waiting={0} />
  );
}

/** The entry that declares a dot (Agent, 07.24 D-01): the only one that reads the person's Approvals inbox. */
function WaitingNavLink(props: NavLinkProps & { count: number }) {
  const waiting = useAgentNeedsYou();
  return <NavLinkView {...props} waiting={waiting} />;
}

/**
 * One rail or drawer entry: icon, label, its live count (`Badge brand`, hidden at 0) and, on an entry that declares
 * one, the amber dot on the icon while something waits for the person (07.24 UI-SPEC § 4.3: never in the count's
 * place; the name says it, so colour is not the only carrier). On the collapsed rail the count sits on the icon's top
 * right, so there the dot moves to its bottom right rather than hide under the count.
 */
export function NavLinkView({
  folded,
  item,
  collapsed,
  onNavigate,
  count,
  waiting,
}: NavLinkProps & {
  count: number;
  /** How many decisions and questions wait for the person; the dot shows above 0 (only the Agent entry passes one). */
  waiting: number;
}) {
  const pathname = usePathname();
  const active = isActive(item, pathname);
  // Keep subscriptions mounted so new work surfaces immediately, even with Tools folded.
  if (folded && !active && count === 0 && waiting === 0) return null;
  const Icon = item.icon;
  const link = (
    <Link
      href={item.href}
      data-testid={`nav-${item.id}`}
      aria-current={active ? "page" : undefined}
      aria-label={
        count > 0 || waiting > 0 ? linkName(item, count, waiting) : collapsed ? item.label : undefined
      }
      onClick={onNavigate}
      className={cn(
        "group relative flex min-h-9 min-w-0 items-center gap-3 rounded-lg px-2.5 font-medium max-lg:h-11 text-[13.5px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/40",
        active
          ? "bg-brand-soft font-semibold text-brand-soft-foreground ring-1 ring-sidebar-primary/10 ring-inset"
          : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
        !item.primary && !item.secondary && "lg:min-h-8",
        !item.primary && !item.secondary && !active && "font-normal text-[13px]",
        onNavigate && "gap-1.5 px-1.5 text-[12.5px]",
        collapsed && "justify-center px-0",
      )}
    >
      <span className="relative flex shrink-0">
        <Icon
          className={cn(
            "size-[18px] shrink-0 transition-colors",
            onNavigate && "size-4",
            active
              ? "text-brand-soft-foreground"
              : "text-muted-foreground group-hover:text-sidebar-accent-foreground",
          )}
          strokeWidth={active ? 2.25 : 1.85}
        />
        {waiting > 0 ? (
          <span
            aria-hidden
            data-testid={`nav-${item.id}-needs-you`}
            className={cn(
              "absolute -right-0.5 size-2 rounded-full bg-amber-600 ring-2 ring-sidebar dark:bg-amber-400",
              collapsed && count > 0 ? "-bottom-0.5" : "-top-0.5",
            )}
          />
        ) : null}
      </span>
      {collapsed ? null : (
        <span className={onNavigate ? "min-w-0 [overflow-wrap:anywhere]" : "truncate"}>{item.label}</span>
      )}
      {count > 0 ? (
        <Badge
          variant="brand"
          aria-hidden
          data-testid={`nav-${item.id}-count`}
          className={cn(
            "rounded-full tabular-nums",
            collapsed
              ? "absolute top-0.5 right-0.5 h-4 min-w-4 px-1 text-[10px]"
              : "ml-auto h-5 min-w-5 px-1.5",
            onNavigate && "h-[18px] min-w-[18px] px-1 text-[10px]",
            active && "bg-primary text-primary-foreground",
          )}
        >
          {countLabel(count)}
        </Badge>
      ) : null}
    </Link>
  );
  return collapsed ? (
    <Tooltip content={item.label} side="right">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

export function NavList({
  me,
  collapsed = false,
  secondary = false,
  onNavigate,
}: {
  /** The signed-in member: entries with a `visible` rule decide from it on the first paint. */
  me: MeResponse;
  collapsed?: boolean;
  /** Render the bottom group (items with `secondary: true`) instead of the main group. */
  secondary?: boolean;
  onNavigate?: () => void;
}) {
  const can = usePermissionCheck();
  const items = NAV_ITEMS.filter(
    (i) =>
      !!i.secondary === secondary &&
      (!i.permission || can(i.permission)) &&
      (!i.anyOf || i.anyOf.some(can)) &&
      isVisible(i, me),
  );
  const folded = useShellPrefs((s) => s.toolsCollapsed);
  const toggle = useShellPrefs((s) => s.toggleTools);
  const tools = items.filter((item) => !item.primary && !item.secondary);
  const link = (item: NavItem, hideIdle = false) => (
    <NavLink key={item.id} item={item} folded={hideIdle} collapsed={collapsed} onNavigate={onNavigate} />
  );
  const trigger = (
    <button
      type="button"
      data-testid="workspace-tools"
      aria-label="Tools"
      aria-expanded={!folded}
      onClick={toggle}
      className={cn(
        "col-span-full mt-1.5 flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 font-medium text-muted-foreground text-xs outline-none hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/40 max-lg:min-h-11",
        collapsed && "justify-center px-0",
        onNavigate && "mt-0 px-1.5",
      )}
    >
      {collapsed ? (
        <Ellipsis aria-hidden className="size-[18px]" />
      ) : (
        <>
          Tools{" "}
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 transition-transform motion-reduce:transition-none",
              folded && "-rotate-90",
            )}
          />
        </>
      )}
    </button>
  );
  return (
    <nav
      aria-label={secondary ? "Secondary" : "Main"}
      className={cn("grid grid-cols-1 gap-0.5", onNavigate && !secondary && "grid-cols-2 gap-x-1")}
    >
      {items.filter((item) => item.primary || item.secondary).map((item) => link(item))}
      {tools.length > 1 ? (
        collapsed ? (
          <Tooltip content={folded ? "Show tools" : "Hide tools"} side="right">
            {trigger}
          </Tooltip>
        ) : (
          trigger
        )
      ) : null}
      {tools.map((item) => link(item, folded && tools.length > 1))}
    </nav>
  );
}
