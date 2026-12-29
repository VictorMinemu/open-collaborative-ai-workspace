"use client";

import { connectLanguage, type MeResponse } from "@ocw/contracts";
import { type SyntheticEvent, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { visibleNavItems } from "@/components/shell/nav";
import { useShell } from "@/components/shell/shell-context";
import { usePermissionCheck, usePermissions } from "@/lib/permissions";
import { useSaveTour } from "@/lib/tour-queries";
import { holeFor, type Rect, type Size } from "./spotlight";
import { TourCoachmark } from "./tour-coachmark";
import { dispatchTour, endTour, type TourAction, useTour } from "./tour-model";
import { anchorFor, stepsFor, type TourStep } from "./tour-steps";

/**
 * Phase 35 (D-08, D-11, D-12; UI-SPEC § 4.2): the guided tour's layer, mounted once in the shell. It resolves the
 * steps when a tour starts (the rail's own visibility rule), and for each step decides where the layer lives:
 * - from 768 px, in `document.body`, with the coachmark as a popover beside the real nav element;
 * - below 768, for drawer steps, inside the open nav drawer (`[data-tour-slot]` in `RailContent`): the drawer is a modal
 *   dialog that makes everything outside it inert, so a card in the body could not take focus;
 * - below 768, for page steps (Search, Settings), in the body with the drawer closed.
 * The scrim catches every pointer event, so a tap on the page or the highlighted element never navigates. How the tour
 * ended is saved on the server (`PUT /me/tour`), never in the browser.
 */
const DRAWER = "[data-mobile-nav]";
const SLOT = `${DRAWER} [data-tour-slot]`;
/** How long a step waits for the drawer (or its closing) before it is dropped: about two seconds of frames. */
const MAX_FRAMES = 120;

/** True while a phone drawer step shows: the shell then ignores the drawer's own close requests (outside press). */
export function tourHoldsDrawer(): boolean {
  const { run } = useTour.getState();
  return run.status === "running" && !!run.steps[run.index]?.drawer;
}

interface Placed {
  id: string;
  container: HTMLElement;
  anchor: HTMLElement;
}

export function TourLayer({ me }: { me: MeResponse }) {
  const run = useTour((s) => s.run);
  const { isDesktop, openMobileNav, closeMobileNav } = useShell();
  const can = usePermissionCheck();
  const loaded = !!usePermissions().data;
  const save = useSaveTour();
  const lang = useMemo(
    () => connectLanguage(typeof navigator === "undefined" ? null : navigator.language),
    [],
  );
  const [placed, setPlaced] = useState<Placed | null>(null);

  // Starting: the steps for this member, once their permissions are known (never padded, never guessed).
  useEffect(() => {
    if (run.status !== "starting" || !loaded) return;
    dispatchTour({
      type: "begin",
      steps: stepsFor({
        visible: visibleNavItems(can, me),
        hasPersonalAgent: (me.personalAgents?.count ?? 0) > 0,
        isDesktop,
        lang,
      }),
    });
  }, [run.status, loaded, can, me, isDesktop, lang]);

  // Ended: save the outcome (retried once, silent), close the drawer if a step had opened it, back to idle.
  const { mutate } = save;
  useEffect(() => {
    if (run.status !== "done" && run.status !== "skipped") return;
    mutate({ state: run.status });
    setPlaced(null);
    closeMobileNav();
    endTour();
  }, [run.status, mutate, closeMobileNav]);

  // Each step: open or close the drawer as the step needs, wait for its container, then find the anchor.
  const step: TourStep | undefined = run.status === "running" ? run.steps[run.index] : undefined;
  const stepId = step?.id;
  const drawer = step?.drawer ?? false;
  // The step object changes identity on a drop elsewhere in the list; its id and placement are what matter.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the step id and its form
  useEffect(() => {
    if (!step) return;
    setPlaced((p) => (p?.id === step.id ? p : null));
    if (drawer) openMobileNav();
    else if (!isDesktop) closeMobileNav();
    let frames = 0;
    let raf = 0;
    const tick = () => {
      const container = containerFor(drawer);
      if (!container) {
        frames += 1;
        if (frames > MAX_FRAMES) dispatchTour({ type: "drop", id: step.id });
        else raf = requestAnimationFrame(tick);
        return;
      }
      const scope = drawer ? container.closest<HTMLElement>(DRAWER) : null;
      const found = anchorFor(step, (id) => !!visibleAnchor(id, scope));
      const anchor = found ? visibleAnchor(found, scope) : null;
      if (!anchor) {
        dispatchTour({ type: "drop", id: step.id });
        return;
      }
      anchor.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
      setPlaced({ id: step.id, container, anchor });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [stepId, drawer, isDesktop, openMobileNav, closeMobileNav]);

  if (!step || placed?.id !== step.id) return null;
  const inDrawer = step.drawer;
  const onAction = (action: TourAction) => dispatchTour(action);
  return createPortal(
    <div data-testid="tour-layer" data-step={step.id} className={inDrawer ? "absolute inset-0" : "contents"}>
      <div
        data-testid="tour-scrim"
        aria-hidden
        onPointerDown={swallow}
        onClick={swallow}
        className={inDrawer ? "absolute inset-0" : "fixed inset-0 z-[60]"}
      >
        <PlacedSpotlight anchor={placed.anchor} container={placed.container} />
      </div>
      <TourCoachmark
        key={step.id}
        step={step}
        index={run.index}
        total={run.steps.length}
        lang={lang}
        form={isDesktop ? "popover" : "card"}
        inDrawer={inDrawer}
        anchor={placed.anchor}
        onAction={onAction}
      />
    </div>,
    placed.container,
  );
}

/** The hole's container: the drawer's tour slot (its own box), or the page's viewport (without scrollbars). */
function frameOf(container: HTMLElement): Rect {
  if (container === document.body) {
    const root = document.documentElement;
    return { x: 0, y: 0, width: root.clientWidth, height: root.clientHeight };
  }
  const r = container.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/**
 * UI-SPEC § 4.2: the hole around the anchor (`holeFor`) in the container's coordinates, measured again when the anchor
 * or the container changes size (ResizeObserver) and on any scroll or resize (capture listeners), one measure per frame.
 */
function useHole(anchor: HTMLElement, container: HTMLElement): { hole: Rect | null; frame: Size } {
  const [state, setState] = useState<{ hole: Rect | null; frame: Size }>(() =>
    measureHole(anchor, container),
  );
  useLayoutEffect(() => {
    let raf = 0;
    const apply = () => {
      const next = measureHole(anchor, container);
      setState((prev) => (sameHole(prev, next) ? prev : next));
    };
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(apply);
    };
    apply();
    const observer = new ResizeObserver(measure);
    observer.observe(anchor);
    observer.observe(container === document.body ? document.documentElement : container);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [anchor, container]);
  return state;
}

function measureHole(anchor: HTMLElement, container: HTMLElement): { hole: Rect | null; frame: Size } {
  const f = frameOf(container);
  const r = anchor.getBoundingClientRect();
  const frame = { width: f.width, height: f.height };
  return {
    hole: holeFor({ x: r.left - f.x, y: r.top - f.y, width: r.width, height: r.height }, frame),
    frame,
  };
}

function sameHole(a: { hole: Rect | null; frame: Size }, b: { hole: Rect | null; frame: Size }): boolean {
  const h = a.hole;
  const k = b.hole;
  const holes =
    h === k || (!!h && !!k && h.x === k.x && h.y === k.y && h.width === k.width && h.height === k.height);
  return holes && a.frame.width === b.frame.width && a.frame.height === b.frame.height;
}

/**
 * The spotlight: one element over the hole, 12 px corners, the scrim colour as a spread shadow around it and the ring
 * with a background offset (the ring alone is too faint against the scrim). Placed by `transform` only; its size is
 * set without a transition.
 */
function Spotlight({ hole }: { hole: Rect | null }) {
  return (
    <div
      data-testid="tour-spotlight"
      aria-hidden
      style={
        hole
          ? { width: hole.width, height: hole.height, transform: `translate(${hole.x}px, ${hole.y}px)` }
          : { opacity: 0 }
      }
      className="pointer-events-none absolute top-0 left-0 rounded-xl shadow-[0_0_0_100vmax_var(--tour-scrim)] ring-2 ring-ring ring-offset-2 ring-offset-background"
    />
  );
}

function PlacedSpotlight({ anchor, container }: { anchor: HTMLElement; container: HTMLElement }) {
  return <Spotlight hole={useHole(anchor, container).hole} />;
}

/** The step's container: the drawer's tour slot once the drawer is open and settled, or the body once it is gone. */
function containerFor(drawer: boolean): HTMLElement | null {
  if (drawer) {
    const slot = document.querySelector<HTMLElement>(SLOT);
    const popup = slot?.closest(DRAWER);
    if (
      !slot ||
      !popup ||
      popup.hasAttribute("data-starting-style") ||
      popup.hasAttribute("data-ending-style")
    )
      return null;
    return slot;
  }
  return document.querySelector(DRAWER) ? null : document.body;
}

/** The first visible element with this test id: inside the drawer for drawer steps, outside it otherwise. */
function visibleAnchor(testId: string, scope: HTMLElement | null): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>(`[data-testid="${CSS.escape(testId)}"]`);
  for (const el of all) {
    const inDrawer = !!el.closest(DRAWER);
    if (scope ? !scope.contains(el) : inDrawer) continue;
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}

function swallow(e: SyntheticEvent) {
  e.preventDefault();
  e.stopPropagation();
}

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
