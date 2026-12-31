"use client";

import { Menu } from "@base-ui/react/menu";
import type { WorkSession } from "@ocw/contracts";
import { MoreHorizontal } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { type KeyboardEvent, type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { useAskMyAgent } from "@/components/chat/ask-my-agent";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenuContent, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { useNewTerminalItems } from "../terminal/terminal-items";
import { menuEntries, rowAssignHint, type SessionMenu, sessionMenu } from "./model";
import { SessionMenuItems, useSessionActions } from "./session-actions-menu";

/**
 * A session row's actions (Phase 07.13.1.1.2, D-05): the shared session menu on any row, three ways.
 * - Right-click (a long press on touch) anywhere on the row opens it as a context menu at the pointer.
 * - A ⋯ button beside the row link (never inside it: a button inside a link is invalid markup and steals its clicks),
 *   named "Session actions for {title}". With a fine pointer it shows on the row's hover or keyboard focus and what
 *   sits in its slot steps aside (`ROW_SLOT_STEP_ASIDE`); on a coarse pointer it is always shown, 44 px.
 * - Shift+F10 or the menu key on the focused row opens the ⋯ menu anchored to the button, focus on its first item;
 *   Escape returns focus to the row. The ⋯ carries `data-row-actions` so the sidebar's arrow-key order skips it (Tab
 *   reaches it).
 * The items come from the row's per-viewer hints (`canRename`, `canArchive`, the assign hint); they only hide, the
 * API decides every action again. A row with nothing to offer stays a plain link.
 * 07.13.1.1.2-05: a row may draw its own items first (`lead`: the people view's Open, then a separator) and its own ⋯
 * (`trigger`: the people row's always-shown button); the right-click area then takes `triggerClassName`.
 */

export const ROW_ACTIONS_COPY = {
  menu: (title: string) => `Session actions for ${title}`,
} as const;

/** Rows put this on their right slot (status, time, "Your turn"), so the ⋯ takes its place with a fine pointer. */
export const ROW_SLOT_STEP_ASIDE =
  "pointer-fine:group-hover/row:invisible pointer-fine:group-has-[:focus-visible]/row:invisible";

/** Rows put this on their link: on touch the ⋯ is always shown (44 px), so the link's content stops before it. */
export const ROW_LINK_RESERVE = "pointer-coarse:pr-12 [@media(hover:none)]:pr-12";

/** Hidden with a fine pointer until the row is hovered or focused, or its menu is open; 44 px on touch. */
const DOTS =
  "absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:bg-sidebar-accent data-popup-open:text-foreground pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-has-[:focus-visible]/row:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:data-popup-open:opacity-100 pointer-coarse:right-0 pointer-coarse:size-11 [@media(hover:none)]:size-11";

/** A keyboard-made `contextmenu` follows the key that opened the ⋯ menu: the context menu ignores it for this long. */
const KEY_OPEN_GRACE_MS = 800;

/**
 * Whether a key on the row's wrapper opens the row's ⋯ menu: Shift+F10 or the menu key, and only when the event comes
 * from the row's own DOM (the link or the ⋯). React bubbles synthetic events through portals, so keys pressed in the
 * row's context menu, its ⋯ menu or its Rename / Assign / Archive dialogs also reach the wrapper; those never open a
 * second menu, and the Rename field keeps its own Shift+F10 (review WR-04).
 */
export function opensRowMenu(
  e: { key: string; shiftKey: boolean; target: unknown },
  row: Pick<Node, "contains"> | null,
): boolean {
  if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return false;
  return row !== null && e.target instanceof Object && row.contains(e.target as Node);
}

export function SessionRowActions({
  session,
  viewerId,
  now,
  children,
  testId = "session-row-actions",
  className,
  lead: first,
  arrange,
  trigger,
  triggerClassName,
}: {
  session: WorkSession;
  viewerId: string | null;
  now: number;
  /** The row link, kept exactly as the row draws it. */
  children: ReactNode;
  testId?: string;
  className?: string;
  /** Items drawn before the shared ones in both menus (a separator follows when shared items come after). */
  lead?: ReactNode;
  /** The sidebar's "Move up", "Move down" and "Reset order" (ADR-0177); null when the row cannot be moved. */
  arrange?: ReactNode;
  /** The ⋯ element to render instead of the hover-revealed one (its own look; it keeps the name and testid). */
  trigger?: ReactElement;
  /** The right-click area's classes (it wraps the link). */
  triggerClassName?: string;
}) {
  const menu = sessionMenu({
    session,
    now,
    canConfigure: session.canRename === true,
    canArchive: session.canArchive === true,
    assign: rowAssignHint(session, viewerId),
  });
  // Nothing to offer: the bare link, and no mutation observers or router for a row that never needs them
  // (07.13.1.1.2-05: a long sidebar mounts one of these per row).
  menu.ask = !!useAskMyAgent();
  const terminal = useNewTerminalItems({ session });
  const lead = terminal ? (
    <>
      {first}
      {terminal}
    </>
  ) : (
    first
  );
  const shared = menuEntries(menu).length > 0;
  if (!shared && lead === undefined && !arrange) return <>{children}</>;
  return (
    <RowActionsMenu
      session={session}
      menu={menu}
      shared={shared}
      testId={testId}
      className={className}
      lead={lead}
      arrange={arrange}
      trigger={trigger}
      triggerClassName={triggerClassName}
    >
      {children}
    </RowActionsMenu>
  );
}

function RowActionsMenu({
  session,
  menu,
  shared,
  children,
  testId,
  className,
  lead,
  arrange,
  trigger,
  triggerClassName,
}: {
  session: WorkSession;
  menu: SessionMenu;
  shared: boolean;
  children: ReactNode;
  testId: string;
  className: string | undefined;
  lead: ReactNode | undefined;
  arrange: ReactNode;
  trigger: ReactElement | undefined;
  triggerClassName: string | undefined;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const actions = useSessionActions(session, {
    // Archiving the open session leaves its page, as the header does; archiving another row stays where it is.
    onArchived: () => {
      if (pathname === `/work-zone/${session.id}`) router.push("/work-zone");
    },
  });
  const [open, setOpen] = useState(false);
  const keyOpenedAt = useRef<number | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  // Opened from the keyboard: focus the first item (an item, not the popup, so the arrows and Enter work at once).
  useEffect(() => {
    if (!open || keyOpenedAt.current === null) return;
    const frame = requestAnimationFrame(() => {
      const first = popupRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
      first?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const items = (
    <>
      {lead}
      {lead !== undefined && shared ? <DropdownMenuSeparator /> : null}
      <SessionMenuItems menu={menu} onSelect={actions.onSelect} arrange={arrange} />
    </>
  );
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!opensRowMenu(e, wrapperRef.current)) return;
    e.preventDefault();
    keyOpenedAt.current = Date.now();
    setOpen(true);
  };
  const rowLink = () => wrapperRef.current?.querySelector<HTMLElement>("a[href]") ?? true;

  // The ⋯ menu is a sibling of the context-menu trigger, not inside it: its portaled popup's events bubble through the
  // React tree, and a right-click or a touch in it must never reach the row's context-menu trigger.
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are the row link's (Shift+F10, the menu key)
    <div ref={wrapperRef} className={cn("group/row relative", className)} onKeyDown={onKeyDown}>
      <ContextMenu
        onOpenChange={(next, details) => {
          // The ⋯ menu already answered the menu key; never a second menu at the row's corner.
          const at = keyOpenedAt.current;
          if (next && at !== null && Date.now() - at < KEY_OPEN_GRACE_MS) details.cancel();
        }}
      >
        <ContextMenuTrigger className={triggerClassName}>{children}</ContextMenuTrigger>
        <ContextMenuContent>{items}</ContextMenuContent>
      </ContextMenu>
      <Menu.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) keyOpenedAt.current = null;
        }}
      >
        <Menu.Trigger
          aria-label={ROW_ACTIONS_COPY.menu(session.title)}
          data-row-actions=""
          data-testid={testId}
          {...(trigger ? { render: trigger } : { className: DOTS })}
          onContextMenu={(e) => {
            // A right-click on the ⋯ opens the same menu, never the browser's. A pointer open: no first-item focus, and
            // focus returns to the ⋯, not the row link (review IN-06; `onOpenChange` does not run for this open).
            e.preventDefault();
            keyOpenedAt.current = null;
            setOpen(true);
          }}
        >
          <MoreHorizontal aria-hidden className={trigger ? undefined : "size-4"} />
        </Menu.Trigger>
        <DropdownMenuContent
          ref={popupRef}
          align="end"
          finalFocus={() => (keyOpenedAt.current !== null ? rowLink() : true)}
        >
          {items}
        </DropdownMenuContent>
      </Menu.Root>
      {actions.dialogs}
    </div>
  );
}
