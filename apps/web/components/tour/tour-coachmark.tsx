"use client";

import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type { ConnectLanguage } from "@ocw/contracts";
import { ArrowLeft } from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { keyAction, type TourAction } from "./tour-model";
import { TOUR_COPY, type TourStep } from "./tour-steps";

/**
 * Phase 35 (UI-SPEC § 4.3, § 4.4): the tour's coachmark. One anatomy in two forms: a Base UI Popover beside the real
 * element from 768 px, a bottom card below (at the bottom of the nav drawer during drawer steps, where the tour layer
 * lives, or of the page). It is remounted per step (the caller keys it by step id), so focus lands on its primary button
 * each time and a screen reader reads the dialog's name and description with it. Tab and Shift+Tab cycle inside it;
 * Esc skips the tour, → and ← move.
 */
export interface TourCoachmarkProps {
  step: TourStep;
  /** 0-based position and the number of steps (the count drops when a step is dropped). */
  index: number;
  total: number;
  lang: ConnectLanguage;
  /** `popover` from 768 px; `card` below. */
  form: "popover" | "card";
  /** The card sits in the nav drawer (absolute at its bottom, icon-only Back) instead of the page (fixed). */
  inDrawer?: boolean;
  /** The popover's anchor: the real nav element. */
  anchor?: Element | null;
  /** The card's place in its container: `top` when the anchor would sit under it (`cardPlacement`). */
  placement?: "bottom" | "top";
  /** The card slides in on its first appearance in a container; on a later step there it fades in (UI-SPEC § 4.5). */
  entrance?: "slide" | "fade";
  /** The step is being left: the coachmark fades out (150 ms) and takes no input while it does. */
  leaving?: boolean;
  /** The card reports its height, so the layer can place it clear of the anchor. */
  onHeight?: (height: number) => void;
  onAction: (action: TourAction) => void;
}

export function TourCoachmark({ form, ...props }: TourCoachmarkProps) {
  return form === "popover" ? <PopoverCoachmark {...props} /> : <CardCoachmark {...props} />;
}

type FormProps = Omit<TourCoachmarkProps, "form">;

function PopoverCoachmark(props: FormProps) {
  const { step, anchor, leaving = false, onAction } = props;
  const primary = useRef<HTMLButtonElement>(null);
  const ids = useCoachmarkIds();
  return (
    <PopoverPrimitive.Root
      open
      modal="trap-focus"
      onOpenChange={(open, details) => {
        // The tour ends only by Skip, Esc or Done: a press outside (the scrim catches it) or focus leaving changes nothing.
        if (!open && details.reason === "escape-key") onAction({ type: "skip" });
      }}
    >
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          className="z-[61] outline-none"
          anchor={anchor}
          side={step.side}
          sideOffset={16}
          collisionPadding={16}
        >
          <PopoverPrimitive.Popup
            initialFocus={primary}
            finalFocus={false}
            aria-modal="true"
            aria-labelledby={ids.title}
            aria-describedby={ids.body}
            data-testid="tour-coachmark"
            data-step={step.id}
            data-form="popover"
            inert={leaving}
            onKeyDown={(e) => onKey(e, onAction)}
            className={cn(
              "relative w-80 rounded-2xl border bg-popover p-4 text-popover-foreground shadow-lg shadow-black/5 outline-none dark:shadow-black/40",
              // UI-SPEC § 4.5: in over 200 ms with translateY(4px) → 0, out over 150 ms; nothing under reduced motion.
              "motion-safe:transition-[opacity,translate] motion-safe:duration-200 motion-safe:ease-out motion-safe:data-starting-style:translate-y-1 data-starting-style:opacity-0 data-ending-style:opacity-0 motion-safe:data-ending-style:duration-150",
              leaving && "pointer-events-none opacity-0 motion-safe:duration-150 motion-safe:ease-in",
            )}
          >
            <PopoverPrimitive.Arrow className="size-3 data-[side=bottom]:-top-1.5 data-[side=left]:-right-1.5 data-[side=right]:-left-1.5 data-[side=top]:-bottom-1.5">
              <span
                aria-hidden
                className="block size-3 rotate-45 border-border bg-popover [[data-side=bottom]>&]:border-t [[data-side=bottom]>&]:border-l [[data-side=left]>&]:border-t [[data-side=left]>&]:border-r [[data-side=right]>&]:border-b [[data-side=right]>&]:border-l [[data-side=top]>&]:border-r [[data-side=top]>&]:border-b"
              />
            </PopoverPrimitive.Arrow>
            <CoachmarkBody {...props} ids={ids} primary={primary} />
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function CardCoachmark(props: FormProps) {
  const {
    step,
    inDrawer = false,
    placement = "bottom",
    entrance = "slide",
    leaving = false,
    onHeight,
    onAction,
  } = props;
  const primary = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const ids = useCoachmarkIds();
  // Focus on the primary button once mounted, and again on the next frame if something (the drawer's own initial
  // focus, a closing menu returning focus to its trigger) moved it away in the same tick.
  useEffect(() => {
    primary.current?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() => {
      if (card.current && !card.current.contains(document.activeElement))
        primary.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !onHeight) return;
    onHeight(el.offsetHeight);
    const observer = new ResizeObserver(() => onHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [onHeight]);
  const top = placement === "top";
  return (
    <div
      ref={card}
      role="dialog"
      aria-modal="true"
      aria-labelledby={ids.title}
      aria-describedby={ids.body}
      data-testid="tour-coachmark"
      data-step={step.id}
      data-form="card"
      data-placement={placement}
      inert={leaving}
      onKeyDown={(e) => onKey(e, onAction)}
      className={cn(
        "inset-x-0 max-h-[45dvh] overflow-y-auto overscroll-contain bg-popover p-5 text-popover-foreground outline-none",
        top
          ? "top-0 rounded-b-3xl border-b pt-[max(20px,env(safe-area-inset-top))] shadow-[0_8px_32px_-12px_rgb(0_0_0/0.25)]"
          : "bottom-0 rounded-t-3xl border-t pb-[max(20px,env(safe-area-inset-bottom))] shadow-[0_-8px_32px_-12px_rgb(0_0_0/0.25)]",
        // UI-SPEC § 4.5: the first appearance slides from its edge (300 ms), a later step fades in (200 ms), leaving
        // fades out (150 ms). Transform and opacity only; nothing under reduced motion.
        entrance === "slide"
          ? cn(
              top ? "motion-safe:starting:-translate-y-full" : "motion-safe:starting:translate-y-full",
              "motion-safe:transition-[translate,opacity] motion-safe:duration-300 motion-safe:ease-[cubic-bezier(0.2,0,0,1)]",
            )
          : "motion-safe:starting:opacity-0 motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-out",
        leaving && "pointer-events-none opacity-0 motion-safe:duration-150 motion-safe:ease-in",
        inDrawer ? "absolute" : "fixed z-[61]",
      )}
    >
      <CoachmarkBody {...props} ids={ids} primary={primary} />
    </div>
  );
}

function useCoachmarkIds() {
  const id = useId();
  return { title: `${id}-title`, body: `${id}-body` };
}

/** Esc / → / ← through `keyAction`; Tab and Shift+Tab cycle over the coachmark's own buttons only. */
function onKey(e: KeyboardEvent<HTMLElement>, onAction: (action: TourAction) => void) {
  if (e.key === "Tab") {
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (buttons.length === 0) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = at < 0 ? 0 : (at + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length;
    buttons[next]?.focus();
    return;
  }
  const action = keyAction(e.key);
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  onAction(action);
}

function CoachmarkBody({
  step,
  index,
  total,
  lang,
  inDrawer = false,
  onAction,
  ids,
  primary,
}: FormProps & { ids: { title: string; body: string }; primary: RefObject<HTMLButtonElement | null> }) {
  const copy = TOUR_COPY[lang];
  const first = index === 0;
  const last = index >= total - 1;
  const count = copy.count.replace("{n}", String(index + 1)).replace("{N}", String(total));
  const size = "h-11 lg:h-9";
  return (
    <>
      <p className="text-muted-foreground text-sm tabular-nums">{count}</p>
      <h2 id={ids.title} className="mt-2 font-semibold text-base text-foreground">
        {step.title}
      </h2>
      <p id={ids.body} className="mt-1 text-muted-foreground text-sm leading-normal">
        {step.body.replace("{shortcut}", shortcut())}
      </p>
      <div className="mt-4 flex items-center gap-2">
        {last ? null : (
          <Button
            variant="ghost"
            data-testid="tour-skip"
            className={cn(size, "mr-auto px-2.5 text-muted-foreground")}
            onClick={() => onAction({ type: "skip" })}
          >
            {copy.skip}
          </Button>
        )}
        {first ? null : inDrawer ? (
          <Button
            variant="outline"
            data-testid="tour-back"
            aria-label={copy.back}
            className={cn(size, "w-11 px-0 lg:w-9", last && "ml-auto")}
            onClick={() => onAction({ type: "back" })}
          >
            <ArrowLeft />
          </Button>
        ) : (
          <Button
            variant="outline"
            data-testid="tour-back"
            className={cn(size, last && "ml-auto")}
            onClick={() => onAction({ type: "back" })}
          >
            <ArrowLeft /> {copy.back}
          </Button>
        )}
        <Button
          ref={primary}
          data-testid={last ? "tour-done" : "tour-next"}
          className={cn(size, first && last && "ml-auto")}
          onClick={() => onAction({ type: "next" })}
        >
          {last ? copy.done : copy.next}
        </Button>
      </div>
    </>
  );
}

/** `RailSearchButton`'s rule: ⌘K on Apple platforms, Ctrl+K elsewhere. */
function shortcut(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
}
