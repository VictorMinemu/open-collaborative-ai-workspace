"use client";

import { connectLanguage, type MeResponse } from "@ocw/contracts";
import { usePathname, useRouter } from "next/navigation";
import { type SyntheticEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { visibleNavItems } from "@/components/shell/nav";
import { useShell } from "@/components/shell/shell-context";
import { usePermissionCheck, usePermissions } from "@/lib/permissions";
import { useSaveTour } from "@/lib/tour-queries";
import { cn } from "@/lib/utils";
import { cardPlacement, holeFor, type Rect, type Size } from "./spotlight";
import { TourCoachmark } from "./tour-coachmark";
import { dispatchTour, endTour, type TourAction, type TourOrigin, type TourRun, useTour } from "./tour-model";
import { anchorFor, stepsFor, TOUR_COPY, type TourStep } from "./tour-steps";

/**
 * Phase 35 (D-08, D-11, D-12; UI-SPEC § 4.2-4.5): the guided tour's layer, mounted once in the shell. It resolves the
 * steps when a tour starts (the rail's own visibility rule), and for each step decides where the layer lives:
 * - from 768 px, in `document.body`, with the coachmark as a popover beside the real nav element;
 * - below 768, for drawer steps, inside the open nav drawer (`[data-tour-slot]` in `RailContent`): the drawer is a modal
 *   dialog that makes everything outside it inert, so a card in the body could not take focus;
 * - below 768, for page steps (Search, Settings), in the body with the drawer closed.
 * The scrim catches every pointer event, so a tap on the page or the highlighted element never navigates (T-35-08-01).
 * Each step's anchor is scrolled into view first and checked again once the scroll ends; a missing one drops the step,
 * so the count stays true (T-35-08-02). How the tour ended is saved on the server (`PUT /me/tour`), never in the browser;
 * the end is announced in a status line and focus goes back to what launched the tour.
 */
const DRAWER = "[data-mobile-nav]";
const SLOT = `${DRAWER} [data-tour-slot]`;
/** The page a re-run starts on when the current one cannot show the tour (UI-SPEC § 4.1). */
const AGENT_HOME = "/agent";
/** How long a step waits for the drawer (or its closing) before it is dropped: about two seconds of frames. */
const MAX_FRAMES = 120;
/** How long a reached step waits for its anchor to render before it is dropped: about half a second. */
const ANCHOR_FRAMES = 30;
/** How long a re-run waits for `/agent` to render its anchors before it begins anyway: about five seconds. */
const HOME_FRAMES = 300;
/** UI-SPEC § 4.5: the step being left fades out over 150 ms. */
const FADE_OUT_MS = 150;
/** 35-RESEARCH A3: a step opens after `scrollend`, or after this long when the event never comes. */
const SCROLL_FALLBACK_MS = 400;

/** Set while the current step runs inside the phone drawer (or is being brought there). */
let holdingDrawer = false;

/** True while a phone drawer step shows: the shell then ignores the drawer's own close requests (outside press). */
export function tourHoldsDrawer(): boolean {
  return holdingDrawer && useTour.getState().run.status === "running";
}

type Form = "popover" | "card";

interface Placed {
  step: TourStep;
  form: Form;
  drawer: boolean;
  container: HTMLElement;
  anchor: HTMLElement;
  /** The card slides in on its first appearance in a container, a later step there fades in. */
  entrance: "slide" | "fade";
}

export function TourLayer({ me }: { me: MeResponse }) {
  const run = useTour((s) => s.run);
  const { isDesktop, openMobileNav, closeMobileNav } = useShell();
  const can = usePermissionCheck();
  const loaded = !!usePermissions().data;
  const { mutate } = useSaveTour();
  const router = useRouter();
  const pathname = usePathname();
  const lang = useMemo(
    () => connectLanguage(typeof navigator === "undefined" ? null : navigator.language),
    [],
  );
  const [placed, setPlaced] = useState<Placed | null>(null);
  const [status, setStatus] = useState("");
  // The shell's drawer callbacks change identity when the drawer's slots mount; the step effect reads them here so it
  // never restarts a step for that.
  const shell = useRef({ openMobileNav, closeMobileNav });
  shell.current = { openMobileNav, closeMobileNav };
  const placedRef = useRef(placed);
  placedRef.current = placed;
  const hasPersonalAgent = (me.personalAgents?.count ?? 0) > 0;

  // Starting: the steps for this member, once their permissions are known (never padded, never guessed). A re-run
  // from a page that cannot show them goes to `/agent` first and begins once its anchors are there.
  const handled = useRef<TourRun | null>(null);
  useEffect(() => {
    if (run.status !== "starting" || !loaded || handled.current === run) return;
    handled.current = run;
    const steps = stepsFor({ visible: visibleNavItems(can, me), hasPersonalAgent, isDesktop, lang });
    const begin = () => {
      if (useTour.getState().run !== run) return;
      setStatus("");
      dispatchTour({ type: "begin", steps });
    };
    if (run.origin !== "menu" || !needsAgentHome(steps, pathname)) {
      begin();
      return;
    }
    router.push(AGENT_HOME);
    let frames = 0;
    const wait = () => {
      if (useTour.getState().run !== run) return;
      frames += 1;
      if (frames > HOME_FRAMES || (onAgentHome(window.location.pathname) && homeReady(steps, isDesktop)))
        begin();
      else requestAnimationFrame(wait);
    };
    requestAnimationFrame(wait);
  }, [run, loaded, can, me, hasPersonalAgent, isDesktop, lang, pathname, router]);

  // Running: browser Back (or Forward) ends the tour as skipped (UI-SPEC § 4.4).
  useEffect(() => {
    if (run.status !== "running") return;
    const onHistory = () => dispatchTour({ type: "skip" });
    window.addEventListener("popstate", onHistory);
    return () => window.removeEventListener("popstate", onHistory);
  }, [run.status]);

  // Ended: save the outcome (retried once, silent), close the drawer if a step had opened it, back to idle; once the
  // drawer is gone (the page outside it is inert while it shows), announce the end and give focus back to the launcher.
  useEffect(() => {
    if (run.status !== "done" && run.status !== "skipped") return;
    const outcome = run.status;
    const origin = run.origin;
    mutate({ state: outcome });
    holdingDrawer = false;
    setPlaced(null);
    shell.current.closeMobileNav();
    endTour();
    const copy = TOUR_COPY[lang];
    afterDrawerCloses(() => {
      setStatus(outcome === "done" ? copy.endStatus : copy.skipStatus);
      focusLauncher(origin);
    });
  }, [run.status, run.origin, mutate, lang]);

  // The current step in this viewport's form: re-resolved when the window crosses 768 px, so the same step shows as
  // the popover or the card without restarting (the count stays the run's).
  const viewSteps = useMemo(
    () =>
      run.status === "running"
        ? stepsFor({ visible: visibleNavItems(can, me), hasPersonalAgent, isDesktop, lang })
        : [],
    [run.status, can, me, hasPersonalAgent, isDesktop, lang],
  );
  const current = run.status === "running" ? run.steps[run.index] : undefined;
  const step = current ? (viewSteps.find((s) => s.id === current.id) ?? current) : undefined;
  const stepRef = useRef(step);
  stepRef.current = step;
  const stepId = step?.id;
  const drawer = step?.drawer ?? false;
  const form: Form = isDesktop ? "popover" : "card";

  // Each step: fade the last one out, open or close the drawer as the step needs, wait for its container and anchor,
  // scroll the anchor into view, check it again once the scroll ends, then show the step. Keyed by the step id and its
  // form; the step object itself is read through a ref (it changes identity when another step is dropped).
  // biome-ignore lint/correctness/useExhaustiveDependencies: stepId re-runs the effect for a new step read via stepRef
  useEffect(() => {
    const target = stepRef.current;
    if (!target) return;
    const cleanups: (() => void)[] = [];
    let live = true;
    const later = (fn: () => void, ms: number) => {
      const t = window.setTimeout(fn, ms);
      cleanups.push(() => window.clearTimeout(t));
    };
    const frame = (fn: () => void) => {
      const r = requestAnimationFrame(fn);
      cleanups.push(() => cancelAnimationFrame(r));
    };
    const drop = () => {
      if (live) dispatchTour({ type: "drop", id: target.id });
    };
    const resolve = (container: HTMLElement): HTMLElement | null => {
      const scope = drawer ? container.closest<HTMLElement>(DRAWER) : null;
      const found = anchorFor(target, (id) => !!visibleAnchor(id, scope));
      return found ? visibleAnchor(found, scope) : null;
    };
    const show = (container: HTMLElement, anchor: HTMLElement) => {
      if (!live) return;
      setPlaced((prev) => ({
        step: target,
        form,
        drawer,
        container,
        anchor,
        entrance: prev && prev.container === container && prev.form === form ? "fade" : "slide",
      }));
    };
    const scrollThenShow = (container: HTMLElement, anchor: HTMLElement) => {
      if (!outOfView(anchor)) {
        show(container, anchor);
        return;
      }
      const reduced = reducedMotion();
      anchor.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        // The anchor is checked again once the scroll ends: it may have gone meanwhile.
        const again = anchor.isConnected && anchor.getClientRects().length > 0 ? anchor : resolve(container);
        if (again) show(container, again);
        else drop();
      };
      if (reduced) {
        frame(settle);
        return;
      }
      document.addEventListener("scrollend", settle, { capture: true, once: true });
      cleanups.push(() => document.removeEventListener("scrollend", settle, { capture: true }));
      later(settle, SCROLL_FALLBACK_MS);
    };
    const findAnchor = (container: HTMLElement, frames: number) => {
      const anchor = resolve(container);
      if (anchor) scrollThenShow(container, anchor);
      else if (frames >= ANCHOR_FRAMES) drop();
      else frame(() => findAnchor(container, frames + 1));
    };
    const waitContainer = (frames: number) => {
      const container = containerFor(drawer);
      if (container) findAnchor(container, 0);
      else if (frames >= MAX_FRAMES) drop();
      else frame(() => waitContainer(frames + 1));
    };
    const prepare = () => {
      // A layer in another container (the page while the drawer opens, or the drawer while it closes) goes now, so
      // it never dims the drawer's own motion.
      const shown = placedRef.current;
      if (shown && shown.drawer !== drawer) setPlaced(null);
      holdingDrawer = drawer;
      if (drawer) shell.current.openMobileNav();
      else if (!isDesktop) shell.current.closeMobileNav();
      waitContainer(0);
    };
    const shown = placedRef.current;
    const leaving = !!shown && (shown.step.id !== target.id || shown.form !== form);
    if (leaving && !reducedMotion()) later(prepare, FADE_OUT_MS);
    else prepare();
    return () => {
      live = false;
      for (const fn of cleanups) fn();
    };
  }, [stepId, drawer, isDesktop, form]);

  const leaving = !!placed && (!step || placed.step.id !== step.id || placed.form !== form);
  const index = placed
    ? Math.max(
        0,
        run.steps.findIndex((s) => s.id === placed.step.id),
      )
    : 0;
  return (
    <>
      {/* UI-SPEC § 4.4: the one announcement of the tour, at its end; each step is read through its dialog. */}
      <p role="status" data-testid="tour-status" className="sr-only">
        {status}
      </p>
      {placed
        ? createPortal(
            <PlacedLayer
              placed={placed}
              leaving={leaving}
              index={index}
              total={run.steps.length}
              lang={lang}
            />,
            placed.container,
          )
        : null}
    </>
  );
}

function PlacedLayer({
  placed,
  leaving,
  index,
  total,
  lang,
}: {
  placed: Placed;
  leaving: boolean;
  index: number;
  total: number;
  lang: ReturnType<typeof connectLanguage>;
}) {
  const { step, form, drawer, anchor, container, entrance } = placed;
  const { hole, frame } = useHole(anchor, container);
  const [cardHeight, setCardHeight] = useState<number | null>(null);
  // Until the card has measured itself, assume its tallest (45dvh), so it never covers the anchor on its first frame.
  const placement = cardPlacement(hole, cardHeight ?? frame.height * 0.45, frame);
  const onAction = (action: TourAction) => {
    if (!leaving) dispatchTour(action);
  };
  return (
    <div data-testid="tour-layer" data-step={step.id} className={drawer ? "absolute inset-0" : "contents"}>
      <div
        data-testid="tour-scrim"
        aria-hidden
        onPointerDown={swallow}
        onClick={swallow}
        className={cn(
          drawer ? "absolute inset-0" : "fixed inset-0 z-[60]",
          // UI-SPEC § 4.5: the scrim fades in over 200 ms when the layer appears; nothing under reduced motion.
          "motion-safe:transition-opacity motion-safe:duration-200 motion-safe:starting:opacity-0",
        )}
      >
        {/* Between steps the hole closes: this veil fades in as the spotlight fades out, so the dim never lifts. */}
        <div
          aria-hidden
          className={cn(
            "absolute inset-0 bg-[var(--tour-scrim)] forced-colors:hidden",
            "motion-safe:transition-opacity",
            leaving || !hole
              ? "opacity-100 motion-safe:duration-150 motion-safe:ease-in"
              : "opacity-0 motion-safe:duration-200 motion-safe:ease-out",
          )}
        />
        <Spotlight hole={hole} hidden={leaving} />
      </div>
      <TourCoachmark
        key={step.id}
        step={step}
        index={index}
        total={total}
        lang={lang}
        form={form}
        inDrawer={drawer}
        anchor={anchor}
        placement={placement}
        entrance={entrance}
        leaving={leaving}
        onHeight={setCardHeight}
        onAction={onAction}
      />
    </div>
  );
}

/** A re-run (UI-SPEC § 4.1) starts on `/agent` unless the current page can show the tour. */
function onAgentHome(pathname: string): boolean {
  return pathname === AGENT_HOME || pathname.startsWith(`${AGENT_HOME}/`);
}

/**
 * Whether a re-run should first go to `/agent`: never when the tour has no Agent step (the section is not the
 * member's), always when a step points at the Agent section's own entries (Pending, Docs), which exist only there, and
 * otherwise when the page shows none of the steps' anchors.
 */
function needsAgentHome(steps: readonly TourStep[], pathname: string): boolean {
  if (onAgentHome(pathname) || !steps.some((s) => s.id === "alter")) return false;
  if (steps.some((s) => s.anchor.startsWith("agent-entry-"))) return true;
  return !steps.some((s) => s.anchors.some((a) => !!visibleAnchor(a, null)));
}

/** `/agent` is ready once the first step's anchor shows and, from 768 px, the Agent section's entries the steps use. */
function homeReady(steps: readonly TourStep[], isDesktop: boolean): boolean {
  if (!isDesktop) return true;
  return steps.every((s) => !s.anchor.startsWith("agent-entry-") || !!visibleAnchor(s.anchor, null));
}

/** Runs `fn` on the frame after the phone drawer has gone (at once on desktop): its close returns focus first. */
function afterDrawerCloses(fn: () => void) {
  let frames = 0;
  const tick = () => {
    frames += 1;
    if (document.querySelector(DRAWER) && frames < MAX_FRAMES) requestAnimationFrame(tick);
    else requestAnimationFrame(fn);
  };
  requestAnimationFrame(tick);
}

/**
 * UI-SPEC § 4.4 `finalFocus`: the visible user-menu trigger after a re-run, the page's composer after an automatic or
 * toast start, and nothing in particular (the body) when neither is there.
 */
function focusLauncher(origin: TourOrigin | null) {
  const target = origin === "menu" ? visibleAnchor("user-menu", null) : composerField();
  if (target) target.focus({ preventScroll: true });
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function composerField(): HTMLElement | null {
  const composer = visibleAnchor("composer", null);
  if (!composer) return null;
  return composer.matches("textarea")
    ? composer
    : (composer.querySelector<HTMLElement>("textarea") ?? composer);
}

/** Whether the anchor is clipped by the viewport or by one of its scrolling ancestors. */
function outOfView(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > window.innerHeight || r.right > window.innerWidth) return true;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const style = getComputedStyle(p);
    if (!/auto|scroll/.test(`${style.overflowY} ${style.overflowX}`)) continue;
    if (p.scrollHeight <= p.clientHeight && p.scrollWidth <= p.clientWidth) continue;
    const b = p.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom || r.left < b.left || r.right > b.right) return true;
  }
  return false;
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
  // An anchor packed between rows may ask for a tighter hole (`data-tour-pad`, px); otherwise the 8 px default.
  const asked = Number(anchor.dataset.tourPad);
  const pad = Number.isFinite(asked) && asked >= 0 ? asked : undefined;
  return {
    hole: holeFor({ x: r.left - f.x, y: r.top - f.y, width: r.width, height: r.height }, frame, pad),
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
 * set without a transition, and only its opacity moves (in 200 ms, out 150 ms; nothing under reduced motion). In forced
 * colours, where shadows are dropped, a 2 px CanvasText outline keeps it visible.
 */
function Spotlight({ hole, hidden }: { hole: Rect | null; hidden: boolean }) {
  return (
    <div
      data-testid="tour-spotlight"
      aria-hidden
      style={
        hole
          ? { width: hole.width, height: hole.height, transform: `translate(${hole.x}px, ${hole.y}px)` }
          : undefined
      }
      className={cn(
        "pointer-events-none absolute top-0 left-0 rounded-xl shadow-[0_0_0_100vmax_var(--tour-scrim)] ring-2 ring-ring ring-offset-2 ring-offset-background",
        "forced-colors:outline-2 forced-colors:outline-solid forced-colors:outline-[color:CanvasText]",
        "motion-safe:transition-opacity",
        hidden || !hole
          ? "opacity-0 motion-safe:duration-150 motion-safe:ease-in"
          : "opacity-100 motion-safe:duration-200 motion-safe:ease-out",
      )}
    />
  );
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
