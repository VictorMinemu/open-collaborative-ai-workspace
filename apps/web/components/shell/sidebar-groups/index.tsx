"use client";

import type { SidebarGroup } from "@ocw/contracts";
import { ArrowDown, ArrowUp, Ellipsis, FolderInput, FolderPlus, Pencil, Trash2 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useSidebarSections } from "@/lib/sidebar-state";
import { cn } from "@/lib/utils";
import { sectionItemClass } from "../section-sidebar";
import { SidebarSectionHeader } from "../sidebar-section-header";
import { type GroupedChat, type SidebarGroupsApi, useSidebarGroupsApi } from "./context";
import { CHAT_DRAG, GROUP_DRAG, GROUPED_DRAG, startDrag, useDropPlace } from "./drag";

export { SidebarGroupsProvider, useSidebarGroupsApi } from "./context";

/** A row of a group: `keep` rows (open, or with something new) stay in sight when the group is closed. */
export interface GroupRow {
  id: string;
  keep: boolean;
  node: ReactNode;
}

const DROP_OVER = "bg-primary/[0.07] ring-1 ring-primary/30 ring-inset";

/** The ⋯ of a row or a header: with a fine pointer on hover, focus or while its menu is open; always, 44 px, on touch. */
const QUIET_BUTTON =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:opacity-100 pointer-fine:opacity-0 pointer-coarse:size-11 [@media(hover:none)]:size-11 [&_svg]:size-3.5";

/**
 * A personal group in a chat list (ADR-0159): the shared section header (its fold is kept like any section's), a ⋯ menu
 * and its chats. A chat dropped on it moves in; another group dropped on it takes its place in the order.
 */
export function SidebarGroupSection({
  group,
  rows,
  className,
}: {
  group: SidebarGroup;
  rows: readonly GroupRow[];
  className?: string;
}) {
  const api = useSidebarGroupsApi();
  const { isOpen, toggle } = useSidebarSections();
  const headingId = useId();
  const key = `group:${group.id}`;
  const open = isOpen(key);
  const shown = open ? rows : rows.filter((r) => r.keep);
  const hidden = open ? [] : rows.filter((r) => !r.keep).map((r) => r.id);
  const drop = useDropPlace([CHAT_DRAG, GROUP_DRAG], (type, id) => {
    if (type === CHAT_DRAG) api?.place(id, group.id);
    else api?.move(id, { onto: group.id })?.();
  });
  return (
    <section
      aria-labelledby={headingId}
      data-testid="sidebar-group"
      data-group-id={group.id}
      data-collapsed={open ? undefined : "true"}
      {...(hidden.length > 0 ? { "data-hidden-chats": hidden.join(" ") } : {})}
      className={cn(
        "grid grid-cols-1 gap-px rounded-lg transition-colors",
        drop.over && DROP_OVER,
        className,
      )}
      {...drop.props}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dragging reorders; the ⋯ menu does it from the keyboard */}
      <div
        draggable={api !== null}
        onDragStart={(e) => startDrag(e, { [GROUP_DRAG]: group.id })}
        data-testid="sidebar-group-header"
      >
        <SidebarSectionHeader
          touch
          announceHidden
          id={headingId}
          title={group.name}
          expanded={open}
          hidden={hidden.length}
          onToggle={() => toggle(key)}
          action={api ? <GroupMenu group={group} empty={rows.length === 0} api={api} /> : null}
        />
      </div>
      {shown.map((r) => r.node)}
      {open && rows.length === 0 ? (
        <p data-testid="sidebar-group-empty" className="px-2.5 py-1.5 text-muted-foreground text-xs">
          No chats yet
        </p>
      ) : null}
    </section>
  );
}

function GroupMenu({ group, empty, api }: { group: SidebarGroup; empty: boolean; api: SidebarGroupsApi }) {
  const [open, setOpen] = useState(false);
  const up = api.move(group.id, "up");
  const down = api.move(group.id, "down");
  // After the menu gave focus back to the ⋯, so the dialog keeps it.
  const later = (run: () => void) => () => void requestAnimationFrame(run);
  return (
    <AiChatMenu
      title={group.name}
      open={open}
      onOpenChange={setOpen}
      testId="sidebar-group-menu"
      trigger={
        <button
          type="button"
          aria-label={`Options for the group ${group.name}`}
          data-testid="sidebar-group-options"
          className={cn(
            QUIET_BUTTON,
            "group-focus-within/section:opacity-100 group-hover/section:opacity-100",
          )}
        >
          <Ellipsis aria-hidden />
        </button>
      }
    >
      <AiChatMenuItem
        icon={<Pencil />}
        testId="sidebar-group-rename"
        onSelect={later(() => api.rename(group))}
      >
        Rename
      </AiChatMenuItem>
      {up ? (
        <AiChatMenuItem icon={<ArrowUp />} testId="sidebar-group-up" onSelect={up}>
          Move up
        </AiChatMenuItem>
      ) : null}
      {down ? (
        <AiChatMenuItem icon={<ArrowDown />} testId="sidebar-group-down" onSelect={down}>
          Move down
        </AiChatMenuItem>
      ) : null}
      <AiChatMenuSeparator />
      <AiChatMenuItem
        icon={<Trash2 />}
        variant="destructive"
        testId="sidebar-group-delete"
        onSelect={later(() => api.remove(group, empty))}
      >
        Delete group
      </AiChatMenuItem>
    </AiChatMenu>
  );
}

/**
 * Makes a chat's row movable: it can be dragged onto a group and, with `button`, gets a "Move to group" button beside
 * its link (a row with its own menu has the item there instead). Outside a list with groups the row stays as it is.
 */
export function GroupableRow({
  chat,
  button = false,
  children,
}: {
  chat: GroupedChat;
  button?: boolean;
  children: ReactNode;
}) {
  const api = useSidebarGroupsApi();
  if (!api) return children;
  const label = `Move ${chat.title} to a group`;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drag of the link inside; the button or the row's menu does the same
    <div
      data-sidebar-chat={chat.id}
      onDragStart={(e) =>
        startDrag(e, { [CHAT_DRAG]: chat.id, ...(api.groupOf(chat.id) ? { [GROUPED_DRAG]: chat.id } : {}) })
      }
      className={cn("min-w-0", button && "group/groupable flex items-center")}
    >
      {children}
      {button ? (
        <button
          type="button"
          aria-label={label}
          title="Move to group"
          data-testid="move-to-group"
          onClick={() => api.pick(chat)}
          className={cn(
            QUIET_BUTTON,
            "group-hover/groupable:opacity-100 group-has-[:focus-visible]/groupable:opacity-100",
            // Takes no width from the name until it shows; on touch it always does.
            "pointer-fine:w-0 pointer-fine:overflow-hidden pointer-fine:group-hover/groupable:w-6 pointer-fine:group-has-[:focus-visible]/groupable:w-6",
          )}
        >
          <FolderInput aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/** The list outside the groups: a chat dragged out of its group and dropped here goes back to its usual place. */
export function UngroupedArea({ children, className }: { children: ReactNode; className?: string }) {
  const api = useSidebarGroupsApi();
  const drop = useDropPlace([GROUPED_DRAG], (_type, id) => api?.place(id, null));
  return (
    <div className={cn("rounded-lg transition-colors", drop.over && DROP_OVER, className)} {...drop.props}>
      {children}
    </div>
  );
}

/** "New group" in a sidebar's header. */
export function NewGroupButton() {
  const api = useSidebarGroupsApi();
  if (!api) return null;
  return (
    <Tooltip content="New group">
      <Button
        variant="ghost"
        size="icon-xs"
        className="max-md:size-11"
        aria-label="New group"
        data-testid="new-group"
        onClick={() => api.create()}
      >
        <FolderPlus />
      </Button>
    </Tooltip>
  );
}

/** The quiet "New group" row at the end of the groups. */
export function NewGroupRow({ className }: { className?: string }) {
  const api = useSidebarGroupsApi();
  if (!api) return null;
  return (
    <button
      type="button"
      data-testid="new-group-row"
      onClick={() => api.create()}
      className={cn(sectionItemClass(false), "gap-2 text-muted-foreground text-xs", className)}
    >
      <FolderPlus aria-hidden className="size-3.5" />
      New group
    </button>
  );
}
