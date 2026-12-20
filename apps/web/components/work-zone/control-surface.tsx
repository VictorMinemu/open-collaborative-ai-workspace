"use client";

import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import {
  type ComponentProps,
  forwardRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";

/** Below Tailwind `sm` (640 px) every composer menu is a bottom sheet (D-16). */
export function useSheetSurface(): boolean {
  return useMediaQuery("(max-width: 639px)", false);
}

/** Arrow keys / Home / End move between the surface's items, disabled ones included (they explain themselves). */
export function moveSurfaceFocus(e: KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const root = e.currentTarget;
  const items = [...root.querySelectorAll<HTMLElement>("[data-surface-item]")];
  if (items.length === 0) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? items.length - 1
        : e.key === "ArrowDown"
          ? at < 0
            ? 0
            : Math.min(items.length - 1, at + 1)
          : at <= 0
            ? 0
            : at - 1;
  items[next]?.focus();
}

/**
 * Where the desktop popover sits relative to its chip. Above by default (the composer sits at the bottom of the
 * screen); the New session chips ask for below so the surface never covers the prompt (07.22 UI-SPEC R3).
 */
export function surfacePositioning(side: "top" | "bottom" = "top", align: "start" | "center" = "start") {
  return { side, align, sideOffset: 8, collisionPadding: 12 } as const;
}

/**
 * The one container for the composer's model, reasoning and permission menus: a popover above its chip on a
 * desktop (or below it with `side="bottom"`), a bottom sheet with the same content on a phone (D-16). Controlled by
 * the caller so a pick can close it.
 */
export function ControlSurface({
  trigger,
  anchor,
  title,
  children,
  testId,
  open,
  onOpenChange,
  align = "start",
  side = "top",
  className,
  sheetClassName,
  initialFocus,
  finalFocus,
}: {
  trigger: ReactElement | null;
  /** Keyboard-only open next to a separate control. */
  anchor?: RefObject<HTMLElement | null>;
  title: string;
  children: ReactNode;
  testId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  align?: "start" | "center";
  /** Which side of the chip the desktop popover opens on (default above). The phone sheet ignores it. */
  side?: "top" | "bottom";
  /** Popover popup (desktop). */
  className?: string;
  /** Sheet body (phone). */
  sheetClassName?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  /**
   * Where focus goes when the desktop popover closes (default: back to the trigger). Phone sheets always return to
   * the trigger, so closing one never pops the keyboard.
   */
  finalFocus?: () => HTMLElement | null;
}) {
  const sheet = useSheetSurface();

  if (sheet) {
    return (
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        {trigger ? <Dialog.Trigger render={trigger} /> : null}
        <SheetContent
          side="bottom"
          data-testid={testId}
          data-surface="sheet"
          initialFocus={initialFocus ?? false}
          onKeyDown={moveSurfaceFocus}
          className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden />
          <SheetTitle className="px-5 pt-3 pb-2 text-[15px]">{title}</SheetTitle>
          <div className={cn("min-h-0 flex-1 overflow-y-auto px-2", sheetClassName)}>{children}</div>
        </SheetContent>
      </Dialog.Root>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      {trigger ? <Popover.Trigger render={trigger} /> : null}
      <Popover.Portal>
        <Popover.Positioner
          {...(anchor ? { anchor } : {})}
          {...surfacePositioning(side, align)}
          className="z-50 outline-none"
        >
          <Popover.Popup
            data-testid={testId}
            data-surface="popover"
            aria-label={title}
            initialFocus={initialFocus ?? true}
            {...(finalFocus ? { finalFocus } : {})}
            onKeyDown={moveSurfaceFocus}
            className={cn(
              "max-h-[min(70vh,34rem)] origin-(--transform-origin) overflow-y-auto rounded-2xl border bg-popover p-1.5 text-popover-foreground shadow-xl shadow-black/8 outline-none dark:shadow-black/50",
              "transition-[transform,scale,opacity] duration-150 ease-out data-ending-style:scale-[0.97] data-starting-style:scale-[0.97] data-ending-style:opacity-0 data-starting-style:opacity-0",
              className,
            )}
          >
            {children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A composer chip (ref-1): quiet text button, highlighted while its surface is open. */
export const ControlChip = forwardRef<HTMLButtonElement, ComponentProps<"button"> & { tone?: "warning" }>(
  function ControlChip({ className, tone, ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        className={cn(
          "inline-flex h-8 min-w-0 shrink items-center max-lg:min-h-11 max-lg:min-w-11 gap-1.5 rounded-lg px-2 text-[13px] text-muted-foreground outline-none transition-colors",
          "hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 data-popup-open:bg-accent data-popup-open:text-foreground",
          "disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent disabled:hover:text-muted-foreground",
          tone === "warning" &&
            "bg-warning/12 text-amber-800 hover:bg-warning/20 hover:text-amber-900 data-popup-open:bg-warning/20 data-popup-open:text-amber-900 dark:text-amber-300 dark:hover:text-amber-200 dark:data-popup-open:text-amber-200",
          className,
        )}
        {...props}
      />
    );
  },
);

/** Section header inside a surface (ref-2: "Reasoning", "Context Window", "Fast Mode"). */
export function SurfaceSection({
  title,
  children,
  note,
  plain = false,
}: {
  title: string;
  children: ReactNode;
  note?: ReactNode;
  /** The section holds no options (a fixed value): its children are not wrapped in a listbox. */
  plain?: boolean;
}) {
  return (
    <div role="group" aria-label={title} className="py-1 [&+&]:mt-1 [&+&]:border-t [&+&]:pt-2">
      <p className="px-2.5 pt-1 pb-1 text-[12px] text-muted-foreground">{title}</p>
      {plain ? children : <SurfaceList label={title}>{children}</SurfaceList>}
      {note ? (
        <p className="px-2.5 pt-1 pb-1 text-[11.5px] text-muted-foreground leading-snug">{note}</p>
      ) : null}
    </div>
  );
}

/**
 * The list a run of `SurfaceOption`s lives in: an option needs a listbox around it (axe `aria-required-parent`; a
 * labelled group alone is not enough). Render it only when it holds at least one option, and keep headers, notes,
 * searches and commands outside it.
 */
export function SurfaceList({
  label,
  children,
  className,
  ...rest
}: { label: string; children: ReactNode; className?: string } & Omit<
  ComponentProps<"div">,
  "role" | "children" | "className"
>) {
  return (
    <div role="listbox" aria-label={label} className={cn("grid gap-0.5", className)} {...rest}>
      {children}
    </div>
  );
}

/** The "Default" tag of ref-2. */
export function DefaultTag() {
  return (
    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border px-1 font-medium text-[10.5px] text-muted-foreground leading-none">
      Default
    </span>
  );
}

/**
 * One selectable row of a surface. Disabled rows stay focusable (`aria-disabled`) and show why as secondary
 * text, so nobody has to guess what the organization or the device refused.
 */
export function SurfaceOption({
  selected,
  action = false,
  disabled = false,
  onSelect,
  children,
  secondary,
  reason,
  className,
  ...rest
}: {
  selected: boolean;
  /** A command in the surface ("New project"), not a choice: a plain button outside any list, never selected. */
  action?: boolean;
  disabled?: boolean;
  onSelect: () => void;
  children: ReactNode;
  secondary?: ReactNode;
  reason?: string | null;
  className?: string;
} & Omit<ComponentProps<"button">, "onSelect" | "children" | "disabled" | "className">) {
  return (
    <button
      type="button"
      {...(action ? {} : { role: "option", "aria-selected": selected })}
      data-surface-item
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) onSelect();
      }}
      className={cn(
        "flex w-full flex-col items-start gap-0.5 rounded-lg px-2.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30",
        selected ? "bg-accent" : "hover:bg-accent/60",
        disabled && "cursor-not-allowed hover:bg-transparent",
        className,
      )}
      {...rest}
    >
      <span
        className={cn(
          "flex max-w-full items-center gap-2 text-[14px] leading-6",
          disabled ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {children}
      </span>
      {secondary ? (
        <span className="max-w-full text-[12.5px] text-muted-foreground leading-snug">{secondary}</span>
      ) : null}
      {reason ? (
        <span
          data-reason
          className="max-w-full text-[12px] text-amber-700 leading-snug dark:text-amber-300/90"
        >
          {reason}
        </span>
      ) : null}
    </button>
  );
}
