"use client";

import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * A context menu (right-click, or a long press on touch) on Base UI's ContextMenu, with the dropdown's look. Its items
 * are the Menu's, so `DropdownMenuItem`, `DropdownMenuSeparator` and friends from `dropdown-menu.tsx` work inside it.
 */

export const ContextMenu = BaseContextMenu.Root;
export const ContextMenuTrigger = BaseContextMenu.Trigger;

/** The popup at the pointer: the same classes as `DropdownMenuContent`, so both menus look alike. */
export function ContextMenuContent({
  className,
  sideOffset = 2,
  ...props
}: ComponentProps<typeof BaseContextMenu.Popup> &
  Pick<ComponentProps<typeof BaseContextMenu.Positioner>, "sideOffset">) {
  return (
    <BaseContextMenu.Portal>
      <BaseContextMenu.Positioner className="z-50 outline-none" sideOffset={sideOffset}>
        <BaseContextMenu.Popup
          data-slot="context-menu-content"
          className={cn(
            "min-w-48 origin-(--transform-origin) overflow-hidden rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg shadow-black/5 outline-none dark:shadow-black/40",
            "transition-[transform,scale,opacity] duration-150 ease-out data-ending-style:scale-95 data-starting-style:scale-95 data-ending-style:opacity-0 data-starting-style:opacity-0",
            className,
          )}
          {...props}
        />
      </BaseContextMenu.Positioner>
    </BaseContextMenu.Portal>
  );
}
